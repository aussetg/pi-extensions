import { describe, expect, it } from "vitest";
import {
  unitPropertyAssignments,
} from "../src/systemd/unit-properties.js";

describe("workflow systemd unit properties", () => {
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
