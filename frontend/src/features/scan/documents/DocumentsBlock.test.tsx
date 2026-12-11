import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { backend, CONFLICT, FORBIDDEN, later, renderPage } from "../../../test/render";
import { endpoint, serviceDetail, snapshot } from "../../../test/fixtures";
import { tokenWithRoles } from "../../../test/token";
import type { ScanDocumentItem } from "../../../shared/api/types";
import { keys } from "../api/queries";
import { ServicePage } from "../pages/ServicePage";

/** The session the mocked provider hands back; each test sets the roles. */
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
const SERVICE = `/api/scan/services/${encodeURIComponent(NAME)}`;
const DOCUMENTS = `${SERVICE}/documents`;
const EXCLUDE = `${SERVICE}/exclude-document`;
const INCLUDE = `${SERVICE}/include-document`;
const DETAIL = serviceDetail({ name: NAME });

/** An `ok` endpoint of v1 and a `partial` one of v2. */
const SERVERS = "api-ref/source/servers/list_servers.rst";
const FLAVORS = "api-ref/source/flavors/list_flavors.rst";

const VERSION: Record<string, string> = { [SERVERS]: "v1", [FLAVORS]: "v2" };

const NO_CONTENT = () => new Response(null, { status: 204 });
/** The panel's refusal of an action that would change nothing, with its own message. */
const REFUSED = (message: string) =>
  new Response(JSON.stringify({ error: { code: "conflict", message } }), {
    status: 409,
    headers: { "Content-Type": "application/json" },
  });

/**
 * A backend that keeps its exclusions: the documents list marks what is
 * excluded at the moment it is asked, lists only that under `excluded=true` -
 * counting, like the panel, before the status and version chips - and the two
 * actions change it, refusing with a 409 as the panel does when there is
 * nothing to change. Pages of `pageSize` rows; a page past the last is answered
 * empty, as the panel answers it. `held` is the backend's own set, for a test
 * that changes it as another user would.
 */
function exclusionBackend(excluded: string[] = [], answers: Record<string, unknown> = {}, pageSize = 20) {
  const held = new Set(excluded);
  const all = (): ScanDocumentItem[] => [
    { ...endpoint({ id: 1, path: SERVERS, title: "Querying servers" }), excluded: held.has(SERVERS) },
    {
      ...endpoint({ id: 2, path: FLAVORS, title: "Querying flavors", overall_status: "partial" }),
      excluded: held.has(FLAVORS),
    },
  ];
  /* The request being answered is the last one the mock recorded. */
  const answering = () => vi.mocked(fetch).mock.calls.at(-1);
  const filtered = () => String(answering()?.[0]).includes("excluded=true");
  const sentPath = () => (JSON.parse(String(answering()?.[1]?.body)) as { path: string }).path;
  const count = (values: string[]) =>
    values.reduce<Record<string, number>>((acc, v) => ({ ...acc, [v]: (acc[v] ?? 0) + 1 }), {});
  const api = backend({
    [SERVICE]: DETAIL,
    [DOCUMENTS]: () => {
      const docs = all().filter((doc) => !filtered() || doc.excluded);
      const page = Number(new URL(String(answering()?.[0]), "http://panel").searchParams.get("page") ?? 1);
      return {
        items: docs.slice((page - 1) * pageSize, page * pageSize),
        total: docs.length,
        page,
        page_size: pageSize,
        doc_counts: { all: docs.length, ...count(docs.map((doc) => doc.overall_status)) },
        version_counts: count(docs.map((doc) => VERSION[doc.path])),
      };
    },
    [EXCLUDE]: () => {
      const path = sentPath();
      if (held.has(path)) return REFUSED(`Document ${path} of ${NAME} is already excluded`);
      held.add(path);
      return NO_CONTENT();
    },
    [INCLUDE]: () => {
      const path = sentPath();
      if (!held.has(path)) return REFUSED(`Document ${path} of ${NAME} is not excluded`);
      held.delete(path);
      return NO_CONTENT();
    },
    ...answers,
  });
  /** Every URL the page asked for, query string included. */
  const urls = () => vi.mocked(fetch).mock.calls.map(([input]) => String(input));
  return { ...api, urls, held };
}

function servicePage(roles: Parameters<typeof tokenWithRoles>, detail = DETAIL) {
  session.token = tokenWithRoles(...roles);
  return renderPage(<ServicePage />, {
    path: `/scan/services/${encodeURIComponent(NAME)}`,
    route: "/scan/services/:name",
    seed: [[keys.service(NAME), detail]],
  });
}

/** The row of the document at this path. */
const rowOf = (path: string) => screen.findByRole("group", { name: path });

/** Opens the row's action and confirms it in the strip under the row. */
async function confirm(path: string, action: "Exclude" | "Include") {
  fireEvent.click(within(await rowOf(path)).getByRole("button", { name: action }));
  const question = action === "Exclude" ? /from the scan\?/ : /in the scan again\?/;
  fireEvent.click(within(screen.getByText(question).parentElement as HTMLElement).getByRole("button", { name: action }));
}

const chip = (name: string) => screen.findByRole("button", { name });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Only the clock is faked, so testing-library's waits still run: each step is a later moment. */
function steppedClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  let now = Date.parse("2026-12-09T10:00:00Z");
  vi.setSystemTime(now);
  return () => vi.setSystemTime((now += 1000));
}

describe("a worker excludes a document and undoes it", () => {
  it("excludes after an inline confirmation, and the row comes back marked in its place", async () => {
    const api = exclusionBackend();
    servicePage(["worker"]);

    fireEvent.click(within(await rowOf(SERVERS)).getByRole("button", { name: "Exclude" }));
    // Nothing is sent before the confirmation, and there is no reason to give.
    expect(api.calls(EXCLUDE)).toBe(0);
    expect(screen.queryByRole("textbox", { name: /reason/i })).toBeNull();
    expect(screen.getByText(`Exclude ${SERVERS} from the scan?`, { exact: false })).toBeInTheDocument();

    fireEvent.click(within(screen.getByText(/from the scan\?/).parentElement as HTMLElement).getByRole("button", { name: "Exclude" }));

    expect(await within(await rowOf(SERVERS)).findByText("Excluded")).toBeInTheDocument();
    expect(api.sent(EXCLUDE)).toEqual([{ path: SERVERS }]);
    // Still in the list, in its place, and only this one marked.
    expect(screen.getAllByRole("group").map((row) => row.getAttribute("aria-label"))).toEqual([SERVERS, FLAVORS]);
    expect(within(await rowOf(FLAVORS)).queryByText("Excluded")).toBeNull();
    // Done, so no longer busy: the undo is offered at once.
    expect(within(await rowOf(SERVERS)).getByRole("button", { name: "Include" })).toBeEnabled();
  });

  it("undoes the exclusion after its own confirmation, and the mark goes away", async () => {
    const api = exclusionBackend([SERVERS]);
    servicePage(["worker"]);

    const row = await rowOf(SERVERS);
    expect(within(row).getByText("Excluded")).toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: "Include" }));
    expect(api.calls(INCLUDE)).toBe(0);

    fireEvent.click(within(screen.getByText(/in the scan again\?/).parentElement as HTMLElement).getByRole("button", { name: "Include" }));

    await waitFor(() => expect(within(row).queryByText("Excluded")).toBeNull());
    expect(api.sent(INCLUDE)).toEqual([{ path: SERVERS }]);
    expect(within(row).getByRole("button", { name: "Exclude" })).toBeInTheDocument();
  });

  it("sends nothing when the confirmation is cancelled", async () => {
    const api = exclusionBackend();
    servicePage(["worker"]);

    fireEvent.click(within(await rowOf(SERVERS)).getByRole("button", { name: "Exclude" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByText(/from the scan\?/)).toBeNull();
    expect(api.calls(EXCLUDE)).toBe(0);
  });

  it("does not open the document's detail on the way", async () => {
    // The row opens its detail on a click; the action inside it must not.
    const api = exclusionBackend();
    servicePage(["worker"]);

    fireEvent.click(within(await rowOf(SERVERS)).getByRole("button", { name: "Exclude" }));

    expect(api.calls(`${DOCUMENTS}/1`)).toBe(0);
  });

  it("keeps every row busy whose action is on its way, not only the last one", async () => {
    const { arrived } = later();
    exclusionBackend([], { [EXCLUDE]: () => arrived });
    servicePage(["worker"]);

    await confirm(SERVERS, "Exclude");
    await confirm(FLAVORS, "Exclude");

    await waitFor(() => expect(within(screen.getByRole("group", { name: FLAVORS })).getByRole("button", { name: "Exclude" })).toBeDisabled());
    expect(within(screen.getByRole("group", { name: SERVERS })).getByRole("button", { name: "Exclude" })).toBeDisabled();
  });
});

describe("a refusal of a document action", () => {
  it("is shown in the page's banner, and the list is read again so the row shows what is true", async () => {
    // A 403 is what a session gets that the page took for a worker; the list
    // is read again whatever the answer, as after a 409 from a stale page.
    const api = exclusionBackend([], { [EXCLUDE]: FORBIDDEN });
    servicePage(["worker"]);
    await rowOf(SERVERS);
    const readsBefore = api.calls(DOCUMENTS);

    await confirm(SERVERS, "Exclude");

    expect(await screen.findByText("Your role does not allow that")).toBeInTheDocument();
    expect(screen.getAllByText("Your role does not allow that")).toHaveLength(1);
    await waitFor(() => expect(api.calls(DOCUMENTS)).toBeGreaterThan(readsBefore));
    expect(within(await rowOf(SERVERS)).queryByText("Excluded")).toBeNull();
  });

  it("is shown for an earlier action that answers after a later one went through", async () => {
    // One hook serves every row: the refusal of the first request must not be
    // lost because a second one was sent while it was on its way.
    const first = later();
    let sent = 0;
    exclusionBackend([], { [EXCLUDE]: () => (++sent === 1 ? first.arrived : NO_CONTENT()) });
    servicePage(["worker"]);

    await confirm(SERVERS, "Exclude");
    await confirm(FLAVORS, "Exclude");
    await waitFor(() => expect(sent).toBe(2));
    first.send(FORBIDDEN);

    expect(await screen.findByText("Your role does not allow that")).toBeInTheDocument();
  });

  it("is shown over an older refusal of another action on the page", async () => {
    // The banner shows one refusal, the newest: a rescan refused earlier must
    // not hide why the exclusion just failed.
    const tick = steppedClock();
    exclusionBackend([], { [`${SERVICE}/rescan`]: CONFLICT, [EXCLUDE]: FORBIDDEN });
    servicePage(["worker"], { ...DETAIL, rescan_reason: "drift" });
    fireEvent.click(await screen.findByRole("button", { name: /rescan/i }));
    expect(await screen.findByText("That could not be done right now")).toBeInTheDocument();
    tick();

    await confirm(SERVERS, "Exclude");

    expect(await screen.findByText("Your role does not allow that")).toBeInTheDocument();
    expect(screen.queryByText("That could not be done right now")).toBeNull();
  });

  it("gives way to a newer refusal of another action on the page", async () => {
    const tick = steppedClock();
    exclusionBackend([], { [`${SERVICE}/rescan`]: CONFLICT, [EXCLUDE]: FORBIDDEN });
    servicePage(["worker"], { ...DETAIL, rescan_reason: "drift" });
    await confirm(SERVERS, "Exclude");
    expect(await screen.findByText("Your role does not allow that")).toBeInTheDocument();
    tick();

    fireEvent.click(await screen.findByRole("button", { name: /rescan/i }));

    expect(await screen.findByText("That could not be done right now")).toBeInTheDocument();
    expect(screen.queryByText("Your role does not allow that")).toBeNull();
  });

  it("of a newer request is not replaced by an older one answering later", async () => {
    // A is asked first and answers last; B, asked after it, is refused first.
    const tick = steppedClock();
    const first = later();
    let sent = 0;
    const api = exclusionBackend([], { [EXCLUDE]: () => (++sent === 1 ? first.arrived : FORBIDDEN) });
    servicePage(["worker"]);

    await confirm(SERVERS, "Exclude");
    tick();
    await confirm(FLAVORS, "Exclude");
    expect(await screen.findByText("Your role does not allow that")).toBeInTheDocument();
    const reads = api.calls(DOCUMENTS);
    first.send(CONFLICT);
    // Every answer is followed by a read of the list: A's has been handled.
    await waitFor(() => expect(api.calls(DOCUMENTS)).toBeGreaterThan(reads));

    expect(screen.getByText("Your role does not allow that")).toBeInTheDocument();
    expect(screen.queryByText("That could not be done right now")).toBeNull();
  });

  it("goes away with every older one when dismissed, so none comes back as if new", async () => {
    const tick = steppedClock();
    exclusionBackend([], { [`${SERVICE}/rescan`]: CONFLICT, [EXCLUDE]: FORBIDDEN });
    servicePage(["worker"], { ...DETAIL, rescan_reason: "drift" });
    fireEvent.click(await screen.findByRole("button", { name: /rescan/i }));
    await screen.findByText("That could not be done right now");
    tick();
    await confirm(SERVERS, "Exclude");
    await screen.findByText("Your role does not allow that");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    expect(screen.queryByText("Your role does not allow that")).toBeNull();
    expect(screen.queryByText("That could not be done right now")).toBeNull();
  });

  it("leaves a request still on its way locked when dismissed", async () => {
    // Only refusals are dismissed: an activation not yet answered keeps the
    // selector disabled, so it cannot be sent twice.
    const latest = snapshot({ id: 9, commit_hash: "b".repeat(40) });
    exclusionBackend([], {
      [EXCLUDE]: FORBIDDEN,
      [`${SERVICE}/snapshots`]: { items: [latest, snapshot()], active_id: 3, latest_id: 9 },
      [`${SERVICE}/snapshots/9/activate`]: later().arrived,
    });
    servicePage(["worker"], { ...DETAIL, latest_snapshot: latest });
    fireEvent.click(await screen.findByRole("button", { name: /Snapshot 3/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Snapshot 9/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Snapshot 3/ })).toBeDisabled());

    await confirm(SERVERS, "Exclude");
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));

    expect(screen.queryByText("Your role does not allow that")).toBeNull();
    expect(screen.getByRole("button", { name: /Snapshot 3/ })).toBeDisabled();
  });

  it("goes away with every older one once the next action goes through", async () => {
    // A rescan refused before is not shown again in its place, as if new.
    const tick = steppedClock();
    let sent = 0;
    exclusionBackend([], {
      [`${SERVICE}/rescan`]: CONFLICT,
      [EXCLUDE]: () => (++sent === 1 ? FORBIDDEN : NO_CONTENT()),
    });
    servicePage(["worker"], { ...DETAIL, rescan_reason: "drift" });
    fireEvent.click(await screen.findByRole("button", { name: /rescan/i }));
    await screen.findByText("That could not be done right now");
    tick();
    await confirm(SERVERS, "Exclude");
    await screen.findByText("Your role does not allow that");

    await confirm(FLAVORS, "Exclude");
    await waitFor(() => expect(sent).toBe(2));

    expect(screen.queryByText("Your role does not allow that")).toBeNull();
    expect(screen.queryByText("That could not be done right now")).toBeNull();
  });

  it("goes away once the next action, of either kind, goes through", async () => {
    // Only one refusal is shown, and it is about what was just asked.
    exclusionBackend([FLAVORS], { [EXCLUDE]: FORBIDDEN });
    servicePage(["worker"]);

    await confirm(SERVERS, "Exclude");
    expect(await screen.findByText("Your role does not allow that")).toBeInTheDocument();
    await confirm(FLAVORS, "Include");

    await waitFor(() => expect(within(screen.getByRole("group", { name: FLAVORS })).queryByText("Excluded")).toBeNull());
    expect(screen.queryByText("Your role does not allow that")).toBeNull();
  });
});

describe("the excluded documents filter", () => {
  it("stands next to the other filters and lists the excluded documents only", async () => {
    const api = exclusionBackend([SERVERS]);
    servicePage(["viewer"]);
    await rowOf(FLAVORS);
    expect(api.urls().some((url) => url.includes("excluded="))).toBe(false);

    fireEvent.click(await chip("excluded"));

    await waitFor(() => expect(screen.queryByRole("group", { name: FLAVORS })).toBeNull());
    expect(api.urls().some((url) => url.includes("excluded=true"))).toBe(true);
    expect(screen.getByRole("group", { name: SERVERS })).toBeInTheDocument();
    expect(await chip("excluded")).toHaveAttribute("aria-pressed", "true");
  });

  it("lists every document again once it is taken off", async () => {
    exclusionBackend([SERVERS]);
    servicePage(["viewer"]);
    await rowOf(FLAVORS);

    fireEvent.click(await chip("excluded"));
    await waitFor(() => expect(screen.queryByRole("group", { name: FLAVORS })).toBeNull());
    fireEvent.click(await chip("excluded"));

    expect(await rowOf(FLAVORS)).toBeInTheDocument();
    expect(await chip("excluded")).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps a version chip in force that it leaves nothing to count, so it can be taken off", async () => {
    // Only the v1 document is excluded: under the filter v2 has no documents.
    exclusionBackend([SERVERS]);
    servicePage(["viewer"]);
    fireEvent.click(await chip("v2 1"));

    fireEvent.click(await chip("excluded"));

    fireEvent.click(await chip("v2 0"));
    await waitFor(() => expect(versionSent()).toBe(false));
  });

  it("keeps a version chip in force that is the only version left to count", async () => {
    // Only the v2 document is excluded: under the filter v2 is the one version.
    exclusionBackend([FLAVORS]);
    servicePage(["viewer"]);
    fireEvent.click(await chip("v2 1"));

    fireEvent.click(await chip("excluded"));
    await waitFor(() => expect(screen.queryByRole("group", { name: SERVERS })).toBeNull());

    expect(await chip("v2 1")).toBeInTheDocument();
  });

  it("keeps a status chip in force that it leaves nothing to count", async () => {
    // Only the ok document is excluded: under the filter nothing is partial.
    exclusionBackend([SERVERS]);
    servicePage(["viewer"]);
    fireEvent.click(await chip("partial 1"));

    fireEvent.click(await chip("excluded"));

    expect(await chip("partial 0")).toBeInTheDocument();
  });
});

/** Whether the last documents request still narrowed to a version. */
function versionSent(): boolean {
  const last = vi
    .mocked(fetch)
    .mock.calls.map(([input]) => String(input))
    .filter((url) => url.includes("/documents?") || url.endsWith("/documents"))
    .at(-1);
  return String(last).includes("api_version=");
}

describe("a viewer sees exclusions but cannot change them", () => {
  it("sees the mark, and no exclude or include action", async () => {
    exclusionBackend([SERVERS]);
    servicePage(["viewer"]);

    // Asserted first, so the absences below are not a page that never loaded.
    expect(within(await rowOf(SERVERS)).getByText("Excluded")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Exclude" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Include" })).toBeNull();
  });
});

describe("the list changing under what is on screen", () => {
  it("moves to the last page left when an undo empties the page in view", async () => {
    exclusionBackend([SERVERS, FLAVORS], {}, 1);
    servicePage(["worker"]);
    fireEvent.click(await chip("excluded"));
    fireEvent.click(await screen.findByRole("button", { name: /Next/ }));
    expect(await screen.findByText("page 2 / 2")).toBeInTheDocument();

    await confirm(FLAVORS, "Include");

    // Page 1 still has a row: shown, not "page 2 / 1" over an empty list.
    expect(await screen.findByText("page 1 / 1")).toBeInTheDocument();
    expect(await rowOf(SERVERS)).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: FLAVORS })).toBeNull();
  });

  it("sends the action the strip asked about, even if a re-read flips the row meanwhile", async () => {
    const api = exclusionBackend();
    servicePage(["worker"]);
    fireEvent.click(within(await rowOf(SERVERS)).getByRole("button", { name: "Exclude" }));

    // Someone else excludes it, and this page reads the list again.
    api.held.add(SERVERS);
    const flavors = within(await rowOf(FLAVORS));
    fireEvent.click(flavors.getByRole("button", { name: "Exclude" }));
    fireEvent.click(within(flavors.getByText(/from the scan\?/).parentElement as HTMLElement).getByRole("button", { name: "Exclude" }));
    expect(await within(await rowOf(SERVERS)).findByText("Excluded")).toBeInTheDocument();

    // The open strip still asks to exclude, and confirming sends that.
    const strip = within(await rowOf(SERVERS));
    expect(strip.getByText(/from the scan\?/)).toBeInTheDocument();
    fireEvent.click(within(strip.getByText(/from the scan\?/).parentElement as HTMLElement).getByRole("button", { name: "Exclude" }));

    await waitFor(() => expect(api.sent(EXCLUDE)).toEqual([{ path: FLAVORS }, { path: SERVERS }]));
    expect(api.calls(INCLUDE)).toBe(0);
    // The panel refuses it - nothing left to do - and the page says why; the row stays excluded.
    expect(await screen.findByText(`Document ${SERVERS} of ${NAME} is already excluded`)).toBeInTheDocument();
    expect(within(await rowOf(SERVERS)).getByText("Excluded")).toBeInTheDocument();
  });
});
