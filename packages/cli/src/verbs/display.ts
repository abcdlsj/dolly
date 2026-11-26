// `dolly display`: list, create and destroy macOS virtual displays hosted by
// the `dolly-driver` service so apps can be staged off the main monitor.

import { UsageError } from "@dolly/core";
import { verb } from "../verb.ts";

export const display = verb({
  name: "display",
  summary: "list, create or destroy a virtual display stage hosted by the driver service",
  usage: "dolly display list | dolly display create [--width 1920] [--height 1080] [--scale 2] [--name \"Dolly Stage\"] | dolly display destroy [displayID]",
  parse(args) {
    const action = (args.positional[0] ?? "list") as "list" | "create" | "destroy";
    if (!["list", "create", "destroy"].includes(action)) {
      throw new UsageError("expected list, create or destroy");
    }
    return {
      action,
      name: args.string("name") ?? "Dolly Stage",
      width: Math.trunc(args.number("width", 1920)),
      height: Math.trunc(args.number("height", 1080)),
      scale: Math.trunc(args.number("scale", 2)),
      id: action === "destroy" && args.positional[1] !== undefined ? args.positionalNumber(1, "a display id") : undefined,
    };
  },
  async run(p, ctx) {
    if (p.action === "list") {
      const { displays } = await ctx.driver.call("display", { action: "list" });
      return { action: "list", count: displays.length, displays };
    }
    if (p.action === "create") {
      const res = await ctx.driver.call("display", {
        action: "create",
        name: p.name,
        width: p.width,
        height: p.height,
        scale: p.scale,
      });
      return { action: "create", display: res.display, count: res.displays.length, displays: res.displays };
    }
    const res = await ctx.driver.call("display", {
      action: "destroy",
      ...(p.id !== undefined ? { id: p.id } : {}),
    });
    return { action: "destroy", destroyed: res.destroyed ?? 0, count: res.displays.length, displays: res.displays };
  },
});
