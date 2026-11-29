// @vitest-environment jsdom
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

// Stand-in for the MSW browser worker. Like msw >= 2.15, it rejects a second
// start() on a worker that is already running.
const { start } = vi.hoisted(() => {
  let started = false;
  return {
    start: vi.fn(async () => {
      if (started) throw new Error("cannot configure an already enabled network");
      started = true;
    }),
  };
});

vi.mock("./browser", () => ({ worker: { start } }));

import { MswProvider } from "./msw-provider";

afterEach(cleanup);

describe("MswProvider", () => {
  it("starts the worker once and renders children when React runs the effect twice", async () => {
    // StrictMode mounts, unmounts and remounts in development, which is what
    // `next dev` does with reactStrictMode on.
    render(
      <StrictMode>
        <MswProvider>
          <p>workspace</p>
        </MswProvider>
      </StrictMode>,
    );

    expect(await screen.findByText("workspace")).toBeInTheDocument();
    expect(screen.queryByText("Could not start the demo")).not.toBeInTheDocument();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("reuses the running worker when the provider mounts again", async () => {
    render(
      <MswProvider>
        <p>second mount</p>
      </MswProvider>,
    );

    expect(await screen.findByText("second mount")).toBeInTheDocument();
    // Call counts reset between tests: no new start() for the running worker.
    expect(start).not.toHaveBeenCalled();
  });
});
