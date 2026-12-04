/**
 * The private owner's live scope table. Only trusted owner code holds T (a
 * physical tree) or a lease. Wire messages contain selectors, never these
 * capabilities. There is deliberately no reconstruction or resume operation.
 *
 * Filesystem operations are serialized; SDK leases in distinct ready scopes
 * are not. Forks suspend the parent. Joins disclose snapshots and resume the
 * very same parent tree, without copying or merging branch contents.
 */
export interface PrivateScopeTree {
  objectName: string;
}

export interface PrivateScopeLease<T extends PrivateScopeTree> {
  readonly ordinal: number;
  readonly scopeId: string;
  readonly operationId: string;
  readonly tree: T;
}

export interface PrivateExperimentLease<T extends PrivateScopeTree> {
  readonly scopeId: string;
  readonly operationId: string;
  readonly tree: T;
}

export interface PrivateScopeTerminal<T extends PrivateScopeTree> {
  readonly scopeId: string;
  readonly operationId: string;
  readonly outcome: "success" | "failure" | "cancelled";
  readonly terminalKey: string;
  readonly tree: T;
}

interface Scope<T extends PrivateScopeTree> {
  tree: T;
  phase: "ready" | "leased" | "forking" | "dormant" | "closing" | "terminal";
  parentFork?: string;
  fork?: string;
  visible: Map<string, T>;
  terminals: Map<string, PrivateScopeTerminal<T>>;
  terminal?: PrivateScopeTerminal<T>;
}

export class PrivateScopeCustody<T extends PrivateScopeTree> {
  private readonly scopes = new Map<string, Scope<T>>();
  private readonly forks = new Map<string, {
    parent: string;
    children: readonly string[];
    joined: boolean;
  }>();
  private readonly leases = new Map<PrivateScopeLease<T>, "issued" | "capturing">();
  private readonly operations = new Set<string>();
  private ordinal = 0;
  private tasks = 0;
  private readonly experiments = new Set<PrivateExperimentLease<T>>();
  private readonly measurements = new Set<T>();
  private closed = false;
  private proposalStarted = false;
  private failure?: unknown;
  private io: Promise<void> = Promise.resolve();

  constructor(private readonly rootScopeId: string, root: T, private readonly storage: {
    /** Must return a fresh held object, with a checked creating receipt. */
    snapshot(source: T, input: {
      role: "fork" | "branch" | "agent" | "terminal" | "command-input" | "command-work" | "command-output" | "measurement" | "rollback" | "proposal";
      scopeId: string;
      operationId: string;
      readOnly: boolean;
      agentOrdinal?: number;
    }): Promise<T>;
    /** Journal publication is part of each operation, not optional telemetry. */
    record(event: Readonly<Record<string, unknown>>): Promise<void>;
  }) {
    this.identifier(rootScopeId);
    this.scopes.set(rootScopeId, {
      tree: root, phase: "ready", visible: new Map(), terminals: new Map(),
    });
  }

  acquire(scopeId: string, operationId: string): PrivateScopeLease<T> {
    const scope = this.ready(scopeId);
    this.identifier(operationId);
    if (this.ordinal >= 64 || this.operations.has(operationId) || this.forks.has(operationId)) {
      throw new Error("Private SDK issuance is exhausted or already consumed");
    }
    const lease = Object.freeze({ ordinal: ++this.ordinal, scopeId, operationId, tree: scope.tree });
    this.operations.add(operationId);
    this.leases.set(lease, "issued");
    scope.phase = "leased";
    return lease;
  }

  /** Command programs never receive the parent's writable tree. The native
   * callback must return only after whole-group drain, including on failure. */
  command<R>(scopeId: string, operationId: string, temporary: boolean,
    execute: (tree: T) => Promise<R>): Promise<R> {
    const scope = this.ready(scopeId);
    this.identifier(operationId);
    if (this.operations.has(operationId) || this.forks.has(operationId) || ++this.tasks > 256) {
      throw new Error("Private command is consumed or exceeds its bound");
    }
    this.operations.add(operationId);
    scope.phase = "leased";
    return (async () => {
      try {
        const tree = await this.serialize(async () => {
          const base = await this.storage.snapshot(scope.tree, {
            role: "command-input", scopeId, operationId, readOnly: true,
          });
          return temporary ? await this.storage.snapshot(base, {
            role: "command-work", scopeId, operationId, readOnly: false,
          }) : base;
        });
        const result = await execute(tree);
        await this.serialize(async () => {
          const output = temporary ? await this.storage.snapshot(tree, {
            role: "command-output", scopeId, operationId, readOnly: true,
          }) : tree;
          await this.storage.record({ kind: "command-complete", scopeId, operationId,
            input: tree.objectName, output: output.objectName,
            unchangedParent: scope.tree.objectName, disposition: "command-not-acceptance" });
          scope.phase = "ready";
        });
        return result;
      } catch (error) { this.failure ??= error; throw error; }
    })();
  }

  measure(scopeId: string, operationId: string): Promise<PrivateExperimentLease<T>> {
    const scope = this.ready(scopeId);
    this.identifier(operationId);
    if (scope.parentFork || this.operations.has(operationId) || this.forks.has(operationId)
      || this.measurements.size >= 33) throw new Error("Private measurement is not a fresh root experiment");
    this.operations.add(operationId);
    scope.phase = "leased";
    return this.serialize(async () => {
      const tree = await this.storage.snapshot(scope.tree, { role: "measurement", scopeId, operationId, readOnly: true });
      const lease = Object.freeze({ scopeId, operationId, tree });
      this.experiments.add(lease);
      this.measurements.add(tree);
      await this.storage.record({ kind: "measurement-held", scopeId, operationId, objectName: tree.objectName,
        unchangedParent: scope.tree.objectName, disposition: "experiment-not-acceptance" });
      return lease;
    });
  }

  /** Only a root-held measured tree may replace W. Never use a checkpoint
   * deserialized from a worker or retire the old W as part of rollback. */
  settleExperiment(lease: PrivateExperimentLease<T>, operationId: string, restore?: T): Promise<T> {
    this.check();
    this.identifier(operationId);
    if (!this.experiments.has(lease) || this.operations.has(operationId) || this.forks.has(operationId)
      || (restore && !this.measurements.has(restore))) throw new Error("Private experiment lease or reference is foreign or consumed");
    this.experiments.delete(lease);
    this.operations.add(operationId);
    return this.serialize(async () => {
      const scope = this.scopes.get(lease.scopeId)!;
      if (scope.phase !== "leased") throw new Error("Private experiment lost exclusive scope");
      const previous = scope.tree;
      if (restore) scope.tree = await this.storage.snapshot(restore, {
        role: "rollback", scopeId: lease.scopeId, operationId, readOnly: false,
      });
      await this.storage.record({ kind: "experiment-settled", scopeId: lease.scopeId, operationId,
        measurementOperationId: lease.operationId, measured: lease.tree.objectName,
        previous: previous.objectName, current: scope.tree.objectName,
        ...(restore ? { restoredFrom: restore.objectName } : {}),
        disposition: "experiment-not-proposal-acceptance" });
      scope.phase = "ready";
      return scope.tree;
    });
  }

  /** stop is supplied by the native process owner and must establish fresh,
   * whole-group drain. SDK completion and saved fence records are not fences. */
  capture(lease: PrivateScopeLease<T>, stop: () => Promise<void>): Promise<T> {
    this.check();
    if (this.leases.get(lease) !== "issued") throw new Error("Private SDK lease is foreign or consumed");
    this.leases.set(lease, "capturing");
    // Start drain immediately, even while another scope is being captured.
    const stopped = Promise.resolve().then(stop);
    void stopped.catch(() => {});
    return this.serialize(async () => {
      await stopped;
      const scope = this.scopes.get(lease.scopeId)!;
      if (scope.phase !== "leased" || scope.tree !== lease.tree) {
        throw new Error("Private SDK lease changed scope custody");
      }
      const tree = await this.storage.snapshot(lease.tree, {
        role: "agent", scopeId: lease.scopeId, operationId: lease.operationId,
        readOnly: true, agentOrdinal: lease.ordinal,
      });
      await this.storage.record({
        kind: "agent-captured", ordinal: lease.ordinal, scopeId: lease.scopeId,
        operationId: lease.operationId, source: lease.tree.objectName,
        captured: tree.objectName, disposition: "captured-not-accepted",
      });
      scope.visible.set(tree.objectName, tree);
      scope.phase = "ready";
      this.leases.delete(lease);
      return tree;
    });
  }

  /** Trusted launcher only, before it has issued any native process. This is
   * not a cancellation fence and must never release a launched worker's W. */
  discardUnissued(lease: PrivateScopeLease<T>): Promise<void> {
    this.check();
    if (this.leases.get(lease) !== "issued") throw new Error("Private SDK lease is foreign or consumed");
    this.leases.set(lease, "capturing");
    return this.serialize(async () => {
      await this.storage.record({
        kind: "agent-not-issued", scopeId: lease.scopeId, operationId: lease.operationId,
        ordinal: lease.ordinal, source: lease.tree.objectName,
      });
      this.scopes.get(lease.scopeId)!.phase = "ready";
      this.leases.delete(lease);
    });
  }

  fork(parentId: string, operationId: string, children: readonly string[]): Promise<void> {
    const parent = this.ready(parentId);
    this.identifier(operationId);
    if (this.forks.has(operationId) || this.forks.size >= 64 || this.operations.has(operationId)
      || children.length > 64 || this.scopes.size + children.length > 128
      || new Set(children).size !== children.length) {
      throw new Error("Private fork is duplicated or exceeds its bound");
    }
    for (const child of children) {
      this.identifier(child);
      if (this.scopes.has(child)) throw new Error("Private fork child is already owned");
    }
    const ownedChildren = Object.freeze([...children]);
    parent.phase = "forking";
    parent.fork = operationId;
    this.forks.set(operationId, { parent: parentId, children: ownedChildren, joined: false });
    // Reserve names synchronously. Overlapping forks cannot claim the same
    // child while the first fork awaits an ioctl.
    for (const child of ownedChildren) {
      this.scopes.set(child, {
        tree: parent.tree, phase: "forking", parentFork: operationId,
        visible: new Map(parent.visible), terminals: new Map(parent.terminals),
      });
    }
    return this.serialize(async () => {
      await this.storage.record({
        kind: "fork-intent", operationId, parent: parentId,
        source: parent.tree.objectName, children: ownedChildren,
      });
      const base = await this.storage.snapshot(parent.tree, {
        role: "fork", scopeId: parentId, operationId, readOnly: true,
      });
      for (const child of ownedChildren) {
        const scope = this.scopes.get(child)!;
        scope.tree = await this.storage.snapshot(base, {
          role: "branch", scopeId: child, operationId, readOnly: false,
        });
      }
      await this.storage.record({
        kind: "fork-complete", operationId, parent: parentId, base: base.objectName,
        children: ownedChildren.map(scopeId => ({
          scopeId, objectName: this.scopes.get(scopeId)!.tree.objectName,
        })),
      });
      for (const child of ownedChildren) this.scopes.get(child)!.phase = "ready";
      parent.phase = "dormant";
    });
  }

  completeLane(scopeId: string, input: {
    operationId: string;
    outcome: PrivateScopeTerminal<T>["outcome"];
    terminalKey: string;
  }): Promise<PrivateScopeTerminal<T>> {
    const scope = this.ready(scopeId);
    if (scope.parentFork !== input.operationId
      || !["success", "failure", "cancelled"].includes(input.outcome)
      || !/^sha256:[a-f0-9]{64}$/u.test(input.terminalKey)) {
      throw new Error("Private lane terminal changed its fork or outcome");
    }
    const owned = { ...input };
    scope.phase = "closing";
    return this.serialize(async () => {
      const tree = await this.storage.snapshot(scope.tree, {
        role: "terminal", scopeId, operationId: owned.operationId, readOnly: true,
      });
      const terminal = Object.freeze({ scopeId, ...owned, tree });
      await this.storage.record({
        kind: "lane-terminal", scopeId, ...owned, objectName: tree.objectName,
        disposition: "evidence-not-acceptance",
      });
      scope.terminal = terminal;
      scope.phase = "terminal";
      return terminal;
    });
  }

  join(parentId: string, operationId: string,
    expected?: readonly { scopeId: string; outcome: string; terminalKey: string }[],
  ): Promise<readonly PrivateScopeTerminal<T>[]> {
    this.check();
    const fork = this.forks.get(operationId), parent = this.scopes.get(parentId);
    if (!fork || fork.joined || fork.parent !== parentId || !parent
      || parent.phase !== "dormant" || parent.fork !== operationId) {
      throw new Error("Private join has no held dormant parent");
    }
    const terminals = fork.children.map(scopeId => {
      const child = this.scopes.get(scopeId)!;
      if (child.phase !== "terminal" || !child.terminal) {
        throw new Error("Private join has an unfinished branch");
      }
      return child.terminal;
    });
    if (expected && (expected.length !== terminals.length || expected.some((entry, index) => {
      const terminal = terminals[index]!;
      return !entry || entry.scopeId !== terminal.scopeId || entry.outcome !== terminal.outcome
        || entry.terminalKey !== terminal.terminalKey;
    }))) throw new Error("Private join changed held lane outcomes");
    // Consume before publication. An interrupted join cannot be retried.
    fork.joined = true;
    return this.serialize(async () => {
      await this.storage.record({
        kind: "join", operationId, parent: parentId,
        unchangedParent: parent.tree.objectName,
        lanes: terminals.map(({ tree, ...terminal }) => ({ ...terminal, objectName: tree.objectName })),
        disposition: "evidence-only-no-merge",
      });
      for (const terminal of terminals) {
        parent.visible.set(terminal.tree.objectName, terminal.tree);
        parent.terminals.set(terminal.scopeId, terminal);
        // Explicit handoffs from completed branches remain independently
        // mountable, not just their terminal filesystem.
        for (const [id, tree] of this.scopes.get(terminal.scopeId)!.visible) parent.visible.set(id, tree);
        for (const [id, child] of this.scopes.get(terminal.scopeId)!.terminals) parent.terminals.set(id, child);
      }
      delete parent.fork;
      parent.phase = "ready";
      return Object.freeze(terminals);
    });
  }

  /** Authority comes from this table, not an object name or caller hash.
   * Sibling captures become visible only after their owning fork joins. */
  evidence(lease: PrivateScopeLease<T>, objectName: string): T {
    this.check();
    if (this.leases.get(lease) !== "issued") throw new Error("Private evidence needs a live SDK lease");
    const tree = this.scopes.get(lease.scopeId)!.visible.get(objectName);
    if (!tree) throw new Error("Private evidence is not causally visible");
    return tree;
  }

  joinedEvidence(lease: PrivateScopeLease<T>): readonly PrivateScopeTerminal<T>[] {
    this.check();
    if (this.leases.get(lease) !== "issued") throw new Error("Private evidence needs a live SDK lease");
    return Object.freeze([...this.scopes.get(lease.scopeId)!.terminals.values()]);
  }

  /** Trusted owner only, after the semantic coordinator and all issued jobs
   * drain. No source selector crosses this boundary: root W may have been
   * replaced by rollback, and the most recent capture may belong to a branch.
   * Consumes root mutation permanently, even if snapshot/publication fails. */
  sealProposal(): Promise<Readonly<{ source: T; proposal: T }>> {
    this.assertComplete();
    if (this.proposalStarted) throw new Error("Private final proposal is already consumed");
    const scope = this.ready(this.rootScopeId);
    this.proposalStarted = true;
    scope.phase = "closing";
    return this.serialize(async () => {
      const operationId = `proposal_${this.rootScopeId.slice(this.rootScopeId.indexOf("_") + 1)}`;
      await this.storage.record({
        kind: "proposal-intent", scopeId: this.rootScopeId,
        source: scope.tree.objectName, disposition: "captured-not-accepted",
      });
      const proposal = await this.storage.snapshot(scope.tree, {
        role: "proposal", scopeId: this.rootScopeId, operationId, readOnly: true,
      });
      await this.storage.record({
        kind: "proposal-captured", scopeId: this.rootScopeId,
        source: scope.tree.objectName, proposal: proposal.objectName,
        disposition: "captured-not-accepted",
      });
      scope.phase = "terminal";
      return Object.freeze({ source: scope.tree, proposal });
    });
  }

  /** Close after native owners have drained. Never authorize removal or reuse. */
  assertProposalSealed(): void {
    this.assertComplete();
    if (!this.proposalStarted || this.scopes.get(this.rootScopeId)?.phase !== "terminal"
      || this.tasks || this.experiments.size) throw new Error("Private proposal boundary is not sealed");
  }

  assertComplete(): void {
    this.check();
    if (this.leases.size || [...this.forks.values()].some(fork => !fork.joined)
      || [...this.scopes.values()].some(scope => scope.phase !== "ready" && scope.phase !== "terminal")) {
      throw new Error("Private scope graph has unfinished leases or joins");
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.io;
    if (this.failure !== undefined) throw this.failure;
    if (this.leases.size || this.experiments.size) throw new Error("Private scope owner closed with outstanding SDK leases or experiments");
  }

  private check() {
    if (this.closed || this.failure !== undefined) throw new Error("Private scope custody requires reconciliation");
  }
  private ready(scopeId: string) {
    this.check();
    const scope = this.scopes.get(scopeId);
    if (!scope || scope.phase !== "ready") throw new Error("Private scope is unknown, busy, dormant or terminal");
    return scope;
  }
  private identifier(value: string) {
    if (typeof value !== "string" || !/^[a-z]+_[a-f0-9]{32}$/u.test(value)) {
      throw new Error("Private scope selector is invalid");
    }
  }
  private serialize<R>(operate: () => Promise<R>): Promise<R> {
    const work = this.io.then(async () => {
      this.check();
      return await operate();
    });
    this.io = work.then(() => {}, error => { this.failure ??= error; });
    return work;
  }
}
