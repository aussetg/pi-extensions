import { describe, expect, it } from "vitest";
import {
  unitPropertyAssignments,
} from "../src/systemd/unit-properties.js";

describe("workflow systemd unit properties", () => {
  it.each(["command", "verification", "measurement"] as const)(
    "%s hides home data and refuses all new socket access",
    kind => {
      const properties = unitPropertyAssignments(kind, {
        sandbox: { network: "private", readWritePaths: ["/run/command-scratch"] },
      });
      expect(properties).toContain("ProtectHome=yes");
      expect(properties).not.toContain("ProtectHome=read-only");
      expect(properties).toContain("SystemCallArchitectures=native");
      expect(properties).toContain("SystemCallErrorNumber=EPERM");
      expect(properties).toContain("LimitCORE=0");
      expect(properties).toContain(
        "SystemCallFilter=~socket socketpair connect bind listen accept accept4",
      );
      expect(properties).toContain(
        "SystemCallFilter=~@mount @privileged ptrace process_vm_readv process_vm_writev",
      );
      expect(properties).toContain("ReadWritePaths=/run/command-scratch");
    },
  );

  it("tolerates absent inaccessible paths without weakening present paths", () => {
    const properties = unitPropertyAssignments("agent", {
      sandbox: {
        network: "host",
        inaccessiblePaths: [
          "/opt/pi-coding-agent",
          "/usr/lib/pi-workflows/releases",
        ],
      },
    });

    expect(properties).toContain(
      "InaccessiblePaths=-/opt/pi-coding-agent",
    );
    expect(properties).toContain(
      "InaccessiblePaths=-/usr/lib/pi-workflows/releases",
    );
  });
});
