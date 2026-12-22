import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, Input, type KeybindingsManager, type TUI, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { PinentryRequest } from "./session.ts";

/** Keys typed this shortly before the prompt opened were meant for the editor. */
const TYPING_MS = 1_500;
/** The prompt accepts keys after this long without one. */
const QUIET_MS = 1_000;

export function promptTitle(request: PinentryRequest): string {
  if (request.kind !== "secret") return "GPG asks for confirmation";
  return `GPG needs your ${request.prompt === "Passphrase" ? "passphrase" : request.prompt || "PIN"}`;
}

export interface DialogOptions {
  request: PinentryRequest;
  /** The command that needs the key. */
  caller: string | undefined;
  lastTypedAt: number;
  tui: Pick<TUI, "requestRender">;
  theme: Pick<Theme, "fg" | "bold">;
  keybindings: Pick<KeybindingsManager, "matches">;
  done: (answer: string | true | undefined) => void;
}

/**
 * Asks for a PIN in the editor's place. A smartcard locks after a few wrong
 * PINs, so a prompt that opens while the user types ignores keys until they
 * stop: the rest of a sentence and its Enter must not be sent as a PIN.
 */
export class PinentryDialog implements Component, Focusable {
  private readonly input = new Input();
  private readonly mask = new Input();
  private quietTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly options: DialogOptions;

  constructor(options: DialogOptions) {
    this.options = options;
    if (Date.now() - options.lastTypedAt < TYPING_MS) this.waitForQuiet();
  }

  get focused(): boolean { return this.mask.focused; }
  set focused(value: boolean) { this.mask.focused = value; }

  private waitForQuiet(): void {
    clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(() => {
      this.quietTimer = undefined;
      this.options.tui.requestRender();
    }, QUIET_MS);
  }

  handleInput(data: string): void {
    const { request, tui, keybindings, done } = this.options;
    if (keybindings.matches(data, "tui.select.cancel")) return done(undefined);
    if (this.quietTimer) return this.waitForQuiet();
    const confirm = keybindings.matches(data, "tui.select.confirm");
    if (request.kind !== "secret") {
      if (confirm) done(true);
      return;
    }
    if (confirm) {
      // An empty PIN is never right.
      if (this.input.getValue()) done(this.input.getValue());
      return;
    }
    this.input.handleInput(data);
    this.mask.setValue("•".repeat([...this.input.getValue()].length));
    tui.requestRender();
  }

  invalidate(): void {}
  dispose(): void { clearTimeout(this.quietTimer); }

  render(width: number): string[] {
    const { theme, request, caller } = this.options;
    const border = theme.fg("warning", "─".repeat(width));
    const inner = Math.max(1, width - 2);
    const wrap = (text: string, style: (text: string) => string) =>
      text.split("\n").flatMap((line) => wrapTextWithAnsi(style(line), inner));
    const secret = request.kind === "secret";
    const lines = [
      ...wrap(promptTitle(request), (text) => theme.fg("accent", theme.bold(text))),
      ...(caller ? [truncateToWidth(theme.fg("muted", caller), inner)] : []),
      "",
      ...(request.description ? [...wrap(request.description, (text) => theme.fg("text", text)), ""] : []),
      ...(request.error ? [...wrap(request.error, (text) => theme.fg("error", text)), ""] : []),
      ...(secret ? [this.mask.render(inner)[0], ""] : []),
      this.quietTimer
        ? theme.fg("warning", "You were typing: keys are ignored until you pause.")
        : theme.fg("dim", secret ? "enter to send · esc to cancel" : request.kind === "confirm" ? "enter to accept · esc to refuse" : "enter to close"),
    ];
    return [border, ...lines.map((line) => truncateToWidth(` ${line}`, width)), border];
  }
}
