import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { backend, renderPage, stubEmptyApi } from "../../../test/render";
import { endpoint, serviceDetail } from "../../../test/fixtures";
import { tokenWithRoles } from "../../../test/token";
import { keys } from "../api/queries";
import type { ScanDocumentItem } from "../../../shared/api/types";
import { RegistryPage } from "./RegistryPage";
import { ServicePage } from "./ServicePage";

/** The session the mocked provider hands back. */
const session = vi.hoisted(() => ({ token: "" }));

vi.mock("react-oidc-context", () => ({
  useAuth: () => ({
    user: { access_token: session.token, profile: { preferred_username: "ada@otc.test" } },
    isAuthenticated: true,
    isLoading: false,
    signinRedirect: vi.fn(),
    signoutRedirect: vi.fn(),
  }),
}));

const NAME = "opentelekomcloud-docs/ecs";
const DOCUMENTS = `/api/scan/services/${encodeURIComponent(NAME)}/documents`;
const SEARCH = "Filter docs…";
const EMPTY = /no endpoint documents found/i;

/** A service whose numbers count no document (ADR-0148): `excluded` of them left out by the user. */
function noneCounted(excluded: number) {
  return serviceDetail({
    name: NAME,
    documents: 0,
    manually_excluded: excluded,
    read_in_full: 0,
    docs_ok: null,
    overall_breakdown: { ok: 0, partial: 0, failed: 0, unsupported: 0 },
  });
}

function listing(rows: ScanDocumentItem[]) {
  return {
    items: rows,
    total: rows.length,
    page: 1,
    page_size: 20,
    doc_counts: { all: rows.length, ok: rows.length },
    version_counts: {},
  };
}

const row = (excluded: boolean): ScanDocumentItem => ({ ...endpoint({ title: "Querying servers" }), excluded });

function servicePage(service = noneCounted(1)) {
  return renderPage(<ServicePage />, {
    path: `/scan/services/${encodeURIComponent(NAME)}`,
    route: "/scan/services/:name",
    seed: [[keys.service(NAME), service]],
  });
}

function registry(item: ReturnType<typeof serviceDetail>) {
  return renderPage(<RegistryPage />, {
    path: "/scan",
    route: "/scan",
    seed: [[keys.services({ status: "all", q: "", sort: "quality", rule: undefined }), { items: [item], counts: { all: 1 } }]],
  });
}

beforeEach(() => {
  session.token = tokenWithRoles("worker");
});
afterEach(() => vi.unstubAllGlobals());

describe("the service page of a service with no document counted", () => {
  it("keeps the list when its documents are excluded, so they can be included again", async () => {
    backend({ [DOCUMENTS]: listing([row(true)]) });

    servicePage(noneCounted(1));

    expect(await screen.findByText("Querying servers")).toBeTruthy();
    expect(screen.getByRole("button", { name: /include/i })).toBeTruthy();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it("shows the empty state at once when nothing is excluded either", () => {
    stubEmptyApi();

    servicePage(noneCounted(0));

    expect(screen.getByText(EMPTY)).toBeTruthy();
  });

  it("keeps the list as it was when its last counted document is excluded", async () => {
    backend({ [DOCUMENTS]: listing([row(false)]) });
    const { client } = servicePage(serviceDetail({ name: NAME, documents: 1 }));
    expect(await screen.findByText("Querying servers")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText(SEARCH), { target: { value: "servers" } });

    act(() => client.setQueryData(keys.service(NAME), noneCounted(1)));

    expect(screen.getByText("Querying servers")).toBeTruthy();
    expect((screen.getByPlaceholderText(SEARCH) as HTMLInputElement).value).toBe("servers");
    expect(screen.queryByText(EMPTY)).toBeNull();
  });
});

describe("the registry row of a service with no document counted", () => {
  beforeEach(() => stubEmptyApi());

  it("says its documents are excluded rather than that none were found", () => {
    registry(noneCounted(2));

    expect(screen.getByText("all 2 docs excluded")).toBeTruthy();
    expect(screen.queryByText("no endpoint docs")).toBeNull();
  });

  it("says no endpoint docs when the scan found none", () => {
    registry(noneCounted(0));

    expect(screen.getByText("no endpoint docs")).toBeTruthy();
  });
});
