import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { backend, renderPage } from "../../../test/render";
import { serviceDetail, snapshot } from "../../../test/fixtures";
import { SnapshotSelector } from "./SnapshotSelector";

const NAME = "opentelekomcloud-docs/ecs";
const SNAPSHOTS = `/api/scan/services/${encodeURIComponent(NAME)}/snapshots`;

function picker(entry: ReturnType<typeof snapshot>) {
  backend({ [SNAPSHOTS]: { items: [entry], active_id: entry.id, latest_id: entry.id } });
  renderPage(
    <SnapshotSelector service={serviceDetail({ name: NAME, active_snapshot: entry })} onActivate={vi.fn()} />,
  );
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`Snapshot ${entry.id}`) }));
}

describe("a snapshot entry's document count", () => {
  it("says how many documents it leaves out, so 0 docs is not read as none found", async () => {
    picker(snapshot({ documents_total: 0, manually_excluded: 2 }));

    expect(await screen.findByText(/0 docs · 2 excluded/)).toBeTruthy();
  });

  it("adds nothing when no document is excluded", async () => {
    picker(snapshot({ documents_total: 3, manually_excluded: 0 }));

    expect(await screen.findByText("3 docs")).toBeTruthy();
    expect(screen.queryByText(/excluded/)).toBeNull();
  });
});
