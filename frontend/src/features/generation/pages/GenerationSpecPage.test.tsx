import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes, useLocation, useNavigate } from "react-router";
import { alertNamed, backend, CONFLICT, FAILED, later, NOT_FOUND, pollAgain, renderPage } from "../../../test/render";
import { endpoint, generationList, layout } from "../../../test/fixtures";
import { keys } from "../../scan/api/queries";
import { createQueryClient } from "../../../shared/api/queryClient";
import { answerStoredLayouts, expectRetryJoinsResources, mockSeeds } from "../../../test/generationMock";
import { tokenWithRoles } from "../../../test/token";
import {
  chooseType,
  confirmResource,
  generationResources,
  generationServices,
  generationSpec,
  resetGenerationMock,
  startGeneration,
} from "../data/mock";
import { FailedOperationEdits } from "../components/FailedOperationEdits";
import { GenerationLayoutPage } from "./GenerationLayoutPage";
import { GenerationListPage } from "./GenerationListPage";
import { GenerationServicePage } from "./GenerationServicePage";
import { GenerationSpecPage } from "./GenerationSpecPage";

/* Every service of the mock with endpoints is in the server's list, with a stored layout. */
const MOCK = mockSeeds();

/** The session the mocked provider hands back; each test sets the roles. */
const session = vi.hoisted(() => ({ token: "" }));

/* These tests go through the prototype's list and the card's Generate, both behind flags, and Generate
   leads to the result while that page is switched on, which the tests drive unless they say otherwise. */
const flags = vi.hoisted(() => ({ showGenResult: true, showGenJobs: true }));
vi.mock("../flags", () => ({
  SHOW_GEN_STATE: true,
  SHOW_LAYOUT_ORIGIN: false,
  get SHOW_GEN_JOBS() {
    return flags.showGenJobs;
  },
  get SHOW_GEN_RESULT() {
    return flags.showGenResult;
  },
}));

vi.mock("react-oidc-context", () => ({
  useAuth: () => ({
    user: { access_token: session.token, profile: { preferred_username: "ada@otc.test" } },
    isAuthenticated: true,
    isLoading: false,
    signinRedirect: vi.fn(),
    signoutRedirect: vi.fn(),
  }),
}));

/* The mock lives in module memory, and the choices and generations below change it. */
/* The mock's targets and resources, behind the switches some tests set (`mockFails`). */
vi.mock("../data/mock", async (importOriginal) =>
  (await import("../../../test/mockFails")).withMockFails(await importOriginal<typeof import("../data/mock")>()),
);

/* The backend these suites expect: nothing beyond the stored layouts. */
let api: ReturnType<typeof answerStoredLayouts>;

beforeEach(() => {
  resetGenerationMock();
  api = answerStoredLayouts();
  session.token = tokenWithRoles("worker");
});

afterEach(() => {
  expect(api.others()).toEqual([]);
  flags.showGenJobs = true;
  vi.unstubAllGlobals();
});

/** Where the page navigated to. */
function Location() {
  const { pathname, search } = useLocation();
  return <output data-testid="location">{pathname + search}</output>;
}

function specPage(path = "/generation/billing-api/spec/v1/v1_invoices") {
  return renderPage(
    <>
      <GenerationSpecPage />
      <Location />
    </>,
    { path, route: "/generation/:name/spec/:version/:resource" },
  );
}

const location = () => screen.getByTestId("location").textContent;
/** The job Generate starts: the first numbered after the seed, running, by the signed-in user, no pull request yet. */
const startedJob = {
  id: 2101,
  status: "running",
  pr: null,
  startedBy: "ada@otc.test",
  startedAt: expect.any(String),
  mergedBy: null,
  mergedAt: null,
  error: null,
};
/** The mock records when a job started; the page does not send it. */
const expectJustNow = (service: string, resource: string) => {
  const job = generationResources(service).find((r) => r.id === resource)?.jobs.python;
  expect(Date.now() - Date.parse(job?.startedAt ?? "")).toBeLessThan(60_000);
};
const cls = (name: string) => screen.getByRole("region", { name });
const field = (clsName: string, name: string) => within(cls(clsName)).getByRole("group", { name });
const operation = (title: string) => screen.getByRole("group", { name: title });
const generateButton = () => screen.getByRole("button", { name: /^Generate for / });
const noGenerateButton = () => expect(screen.queryByRole("button", { name: /^Generate for / })).toBeNull();
/** Open the problem of a field, by the tag it carries. */
const openProblem = (clsName: string, name: string, tag: string) =>
  fireEvent.click(within(field(clsName, name)).getByRole("button", { name: tag }));
/** The button offering a type for a field's problem. */
const option = (clsName: string, name: string, type: string) =>
  within(field(clsName, name)).getByText(type, { selector: "button > span" }).closest("button") as HTMLElement;

describe("the spec of invoices v1 on the in-memory mock", () => {
  it("shows the operations, the classes, the fields decided before it was generated and the job in review, with no dependencies block", async () => {
    specPage();

    expect(screen.getByText("Loading service…")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "billing_api.invoices" })).toBeInTheDocument();
    expect(screen.getByText("confirmed")).toBeInTheDocument();
    expect(
      screen.getByText("Generation spec · Python SDK · v1 · 4 operations · 4 base · 0 custom · 2 classes"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "billing-api layout" })).toHaveAttribute("href", "/generation/billing-api");

    const list = operation("List invoices of a project");
    expect(within(list).getByText("base")).toBeInTheDocument();
    expect(within(list).getByText("GET")).toBeInTheDocument();
    expect(within(list).getByText("/v1/billing/invoices")).toBeInTheDocument();
    expect(within(list).getByText("invoices.list()")).toBeInTheDocument();
    expect(within(list).getByTitle("Open this document in the repository at the scanned commit")).toHaveAttribute(
      "href",
      "https://github.com/opentelekomcloud-docs/billing-api/blob/mockcommit/api-ref/source/invoices/list-invoices.rst",
    );
    expect(within(operation("Query invoice details")).getByText("invoices.get()")).toBeInTheDocument();
    expect(within(operation("Create a manual invoice")).getByText("invoices.create()")).toBeInTheDocument();
    expect(within(operation("Cancel an invoice")).getByText("invoices.delete()")).toBeInTheDocument();

    expect(within(cls("Invoice")).getByText("5 fields")).toBeInTheDocument();
    // it is generated already, so both its problems were decided first
    expect(within(cls("Invoice")).queryByText(/to decide/)).toBeNull();
    expect(within(cls("InvoiceItem")).getByText("3 fields")).toBeInTheDocument();
    expect(within(cls("InvoiceItem")).queryByText(/to decide/)).toBeNull();

    const amount = field("Invoice", "amount");
    expect(within(amount).getByTitle("Integer")).toBeInTheDocument();
    expect(within(amount).getByText("yes")).toBeInTheDocument();
    expect(within(amount).getByRole("button", { name: "resolved" })).toHaveAttribute(
      "title",
      "Conflict: the create page documents this field as String, the get page as Integer. Pick the type the SDK should use before generating.",
    );
    const items = field("Invoice", "items");
    expect(within(items).getByTitle("List[InvoiceItem]")).toBeInTheDocument();
    expect(within(items).queryByText("⚠ Unknown")).toBeNull();
    expect(within(items).getByText("—")).toBeInTheDocument();
    expect(within(items).getByRole("button", { name: "resolved" })).toBeInTheDocument();
    expect(within(field("Invoice", "created_at")).queryByRole("button")).toBeNull();
    // nothing is open until a problem is clicked
    expect(screen.queryByText("Use this type")).toBeNull();

    openProblem("Invoice", "items", "resolved");
    expect(option("Invoice", "items", "List[InvoiceItem]")).toHaveAttribute("aria-pressed", "true");
    expect(
      within(field("Invoice", "items")).getByText(/^chosen by valeriia · \d\d\/\d\d\/2026, \d\d:\d\d$/),
    ).toBeInTheDocument();
    // the day on screen is the viewer's; the moment, before the generation started, is the data's
    expect(
      generationSpec("billing-api", "v1_invoices").classes[0].fields.find((f) => f.name === "items")?.issue?.choice,
    ).toEqual({ type: "List[InvoiceItem]", by: "valeriia", at: "2026-08-11T14:15:00Z" });

    // generated on Python SDK already: its job stands in place of Generate, as on the card, and leads to the result
    expect(screen.getByRole("link", { name: "in review · PR 131" })).toHaveAttribute(
      "href",
      "/generation/billing-api/result/v1/v1_invoices",
    );
    noGenerateButton();
    expect(screen.queryByText(/^decide the/)).toBeNull();
    expect(screen.queryByText(/Dependencies/)).toBeNull();
  });

  it("opens a type conflict, takes the choice back, and records who chose a type and when", async () => {
    specPage();

    await screen.findByRole("heading", { name: "billing_api.invoices" });
    openProblem("Invoice", "amount", "resolved");

    const amount = field("Invoice", "amount");
    expect(within(amount).getByText(/^Conflict: the create page/)).toBeInTheDocument();
    expect(within(amount).getByRole("link", { name: "create-invoice.rst" })).toHaveAttribute(
      "href",
      "https://github.com/opentelekomcloud-docs/billing-api/blob/mockcommit/api-ref/source/invoices/create-invoice.rst",
    );
    expect(within(amount).getByRole("link", { name: "show-invoice.rst" })).toBeInTheDocument();
    expect(within(amount).getByText("Use this type")).toBeInTheDocument();
    expect(option("Invoice", "amount", "Integer")).toHaveTextContent("as in show-invoice.rst");
    expect(option("Invoice", "amount", "Integer")).toHaveAttribute("aria-pressed", "true");
    expect(within(amount).getByText(/^chosen by valeriia · \d\d\/\d\d\/2026, \d\d:\d\d$/)).toBeInTheDocument();
    expect(
      generationSpec("billing-api", "v1_invoices").classes[0].fields.find((f) => f.name === "amount")?.issue?.choice,
    ).toEqual({ type: "Integer", by: "valeriia", at: "2026-08-11T14:12:00Z" });

    fireEvent.click(within(amount).getByRole("button", { name: "Clear choice" }));

    expect(await within(field("Invoice", "amount")).findByRole("button", { name: "type conflict" })).toBeInTheDocument();
    expect(within(field("Invoice", "amount")).queryByText(/^chosen by/)).toBeNull();
    expect(within(field("Invoice", "amount")).queryByRole("button", { name: "Clear choice" })).toBeNull();
    expect(option("Invoice", "amount", "Integer")).toHaveAttribute("aria-pressed", "false");
    expect(option("Invoice", "amount", "String")).toHaveAttribute("aria-pressed", "false");
    expect(within(field("Invoice", "amount")).getByTitle("Integer")).toBeInTheDocument();
    expect(within(cls("Invoice")).getByText("1 to decide")).toBeInTheDocument();
    expect(generationSpec("billing-api", "v1_invoices").classes[0].fields[2].issue?.choice).toBeNull();

    fireEvent.click(option("Invoice", "amount", "String"));

    expect(await within(field("Invoice", "amount")).findByRole("button", { name: "resolved" })).toBeInTheDocument();
    expect(option("Invoice", "amount", "String")).toHaveAttribute("aria-pressed", "true");
    expect(within(field("Invoice", "amount")).getByTitle("String")).toBeInTheDocument();
    expect(
      within(field("Invoice", "amount")).getByText(/^chosen by ada@otc\.test · \d\d\/\d\d\/\d{4}, \d\d:\d\d$/),
    ).toBeInTheDocument();
    expect(within(cls("Invoice")).queryByText(/to decide/)).toBeNull();

    const recorded = generationSpec("billing-api", "v1_invoices").classes[0].fields.find((f) => f.name === "amount");
    expect(recorded?.issue?.choice?.type).toBe("String");
    expect(recorded?.issue?.choice?.by).toBe("ada@otc.test");
    expect(Date.now() - Date.parse(recorded?.issue?.choice?.at ?? "")).toBeLessThan(60_000);
  });

  it("changes a choice, takes it back by choosing it again, and keeps one problem open at a time", async () => {
    specPage();

    await screen.findByRole("heading", { name: "billing_api.invoices" });
    openProblem("Invoice", "items", "resolved");
    fireEvent.click(option("Invoice", "items", "List[String]"));
    expect(await within(field("Invoice", "items")).findByTitle("List[String]")).toBeInTheDocument();
    expect(option("Invoice", "items", "List[InvoiceItem]")).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(option("Invoice", "items", "List[InvoiceItem]"));
    expect(await within(field("Invoice", "items")).findByTitle("List[InvoiceItem]")).toBeInTheDocument();
    expect(option("Invoice", "items", "List[String]")).toHaveAttribute("aria-pressed", "false");
    expect(within(field("Invoice", "items")).queryByText("⚠ Unknown")).toBeNull();

    fireEvent.click(option("Invoice", "items", "List[InvoiceItem]"));
    expect(await within(field("Invoice", "items")).findByText("⚠ Unknown")).toBeInTheDocument();
    expect(within(field("Invoice", "items")).getByRole("button", { name: "unknown type" })).toBeInTheDocument();

    openProblem("Invoice", "amount", "resolved");
    expect(screen.getAllByText("Use this type")).toHaveLength(1);
    expect(within(field("Invoice", "amount")).getByText("Use this type")).toBeInTheDocument();

    openProblem("Invoice", "amount", "resolved");
    expect(screen.queryByText("Use this type")).toBeNull();
  });

  it("holds Generate until every field is decided, and says why it is refused when someone generated meanwhile", async () => {
    confirmResource("billing-api", "v1_payments", "valeriia");
    specPage("/generation/billing-api/spec/v1/v1_payments");

    await screen.findByRole("heading", { name: "billing_api.payments" });
    expect(generateButton()).toBeDisabled();
    expect(screen.getByText("decide the highlighted field first")).toBeInTheDocument();

    openProblem("Payment", "method", "unknown type");
    fireEvent.click(option("Payment", "method", "String"));
    await within(field("Payment", "method")).findByRole("button", { name: "resolved" });

    expect(generateButton()).toBeEnabled();
    expect(screen.queryByText(/^decide the/)).toBeNull();
    expect(within(cls("Payment")).queryByText(/to decide/)).toBeNull();

    // someone starts it elsewhere before this page has heard of it
    startGeneration("billing-api", "v1_payments", "python", "valeriia");
    fireEvent.click(generateButton());

    expect(await screen.findByText("That did not go through")).toBeInTheDocument();
    expect(screen.getByText("payments is generating on Python SDK")).toBeInTheDocument();
    expect(location()).toBe("/generation/billing-api/spec/v1/v1_payments");
    // with the refusal the page hears of that job, and shows it in place of Generate
    expect(await screen.findByRole("link", { name: "generating" })).toHaveAttribute(
      "href",
      "/generation/billing-api/result/v1/v1_payments",
    );
    noGenerateButton();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByText("That did not go through")).toBeNull());
  });

  it("says why Generate is refused when someone took a choice back meanwhile, and shows the field to decide", async () => {
    confirmResource("billing-api", "v1_payments", "valeriia");
    chooseType("billing-api", "v1_payments", "Payment", "method", "String", "valeriia");
    specPage("/generation/billing-api/spec/v1/v1_payments");

    await screen.findByRole("heading", { name: "billing_api.payments" });
    expect(within(field("Payment", "method")).getByRole("button", { name: "resolved" })).toBeInTheDocument();
    expect(generateButton()).toBeEnabled();

    // someone takes the choice back elsewhere before this page has heard of it
    chooseType("billing-api", "v1_payments", "Payment", "method", null, "valeriia");
    fireEvent.click(generateButton());

    expect(await screen.findByText("payments cannot be generated: 1 field(s) still to decide")).toBeInTheDocument();
    // with the refusal the page hears of it: the field is open again, and it holds Generate
    expect(await within(field("Payment", "method")).findByRole("button", { name: "unknown type" })).toBeInTheDocument();
    expect(within(cls("Payment")).getByText("1 to decide")).toBeInTheDocument();
    expect(generateButton()).toBeDisabled();
    expect(screen.getByText("decide the highlighted field first")).toBeInTheDocument();
    expect(location()).toBe("/generation/billing-api/spec/v1/v1_payments");
    expect(generationResources("billing-api").find((r) => r.id === "v1_payments")?.jobs).toEqual({});
  });

  it("works on the target in the address, holds Generate there as the card does, and keeps the target on the way back", async () => {
    chooseType("billing-api", "v1_invoices", "Invoice", "amount", null, "valeriia");
    specPage("/generation/billing-api/spec/v1/v1_invoices?target=ansible");

    expect(
      await screen.findByText("Generation spec · Ansible modules · v1 · 4 operations · 4 base · 0 custom · 2 classes"),
    ).toBeInTheDocument();
    expect(within(cls("Invoice")).getByText("1 to decide")).toBeInTheDocument();
    expect(generateButton()).toHaveTextContent("Generate for Ansible modules");
    expect(generateButton()).toBeDisabled();
    // the card's reason comes first; the open field is not the one named
    expect(screen.getByText("waits on Python SDK")).toBeInTheDocument();
    expect(screen.queryByText(/^decide the/)).toBeNull();
    // Python SDK's job is not this target's
    expect(screen.queryByRole("link", { name: /in review/ })).toBeNull();
    expect(screen.getByRole("link", { name: "billing-api layout" })).toHaveAttribute(
      "href",
      "/generation/billing-api?target=ansible",
    );
  });
});

describe("a service without targets", () => {
  it("says there is no target to generate for, and Retry asks for the targets again", async () => {
    renderPage(<GenerationSpecPage />, {
      path: "/generation/billing-api/spec/v1/v1_invoices",
      route: "/generation/:name/spec/:version/:resource",
      seed: [[keys.genTargets, []]],
    });

    expect(await screen.findByText("No target to generate for")).toBeInTheDocument();
    expect(screen.queryByText("Failed to load service")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("heading", { name: "billing_api.invoices" })).toBeInTheDocument();
    expect(screen.queryByText("No target to generate for")).toBeNull();
  });
});

describe("a refresh of the resources that fails", () => {
  it("joins a refresh of the resources already asking when Retry is clicked (ADR-0081, ADR-0084)", async () => {
    const { client } = specPage();
    expect(await screen.findByRole("heading", { name: "billing_api.invoices" })).toBeInTheDocument();
    await expectRetryJoinsResources(client, "billing-api");
  });
});

describe("the spec of payments v1 on the in-memory mock", () => {
  it("shows a field of unknown type left to decide, what the docs say of it and the types to choose from", async () => {
    specPage("/generation/billing-api/spec/v1/v1_payments");

    expect(await screen.findByRole("heading", { name: "billing_api.payments" })).toBeInTheDocument();
    expect(screen.getByText("auto")).toBeInTheDocument();
    expect(
      screen.getByText("Generation spec · Python SDK · v1 · 3 operations · 3 base · 0 custom · 1 class"),
    ).toBeInTheDocument();
    expect(within(operation("List payments")).getByText("payments.list()")).toBeInTheDocument();
    expect(within(operation("Submit a payment")).getByText("payments.create()")).toBeInTheDocument();
    expect(within(operation("Update payment method")).getByText("payments.update()")).toBeInTheDocument();

    expect(within(cls("Payment")).getByText("4 fields")).toBeInTheDocument();
    expect(within(cls("Payment")).getByText("1 to decide")).toBeInTheDocument();

    const method = field("Payment", "method");
    expect(within(method).getByText("⚠ Unknown")).toHaveClass("text-amber-700");
    expect(within(method).getByText("yes")).toBeInTheDocument();
    expect(within(method).getByText("Payment method")).toBeInTheDocument();
    expect(within(method).getByRole("button", { name: "unknown type" })).toHaveAttribute(
      "title",
      "Type not recognized — the table cell reads “enum (see below)” and the values are only in prose. Choose an enum or a plain string.",
    );
    // only the field left to decide is highlighted
    expect(method.firstElementChild).toHaveClass("bg-amber-50");
    expect(field("Payment", "invoice_id").firstElementChild).toHaveClass("bg-white");
    expect(within(field("Payment", "invoice_id")).getByTitle("String")).toBeInTheDocument();
    expect(within(field("Payment", "paid_at")).queryByRole("button")).toBeNull();

    openProblem("Payment", "method", "unknown type");
    expect(within(method).getByText(/^Type not recognized — the table cell reads/)).toBeInTheDocument();
    expect(within(method).getByRole("link", { name: "create-payment.rst" })).toHaveAttribute(
      "href",
      "https://github.com/opentelekomcloud-docs/billing-api/blob/mockcommit/api-ref/source/payments/create-payment.rst",
    );
    expect(option("Payment", "method", "Enum[PaymentMethod]")).toHaveTextContent(
      "values listed in the prose below the table",
    );
    expect(option("Payment", "method", "Enum[PaymentMethod]")).toHaveAttribute("aria-pressed", "false");
    expect(option("Payment", "method", "String")).toHaveTextContent("accept any value");
    expect(option("Payment", "method", "String")).toHaveAttribute("aria-pressed", "false");
    // nobody has chosen, so there is no one to name and nothing to take back
    expect(within(method).queryByText(/^chosen by/)).toBeNull();
    expect(within(method).queryByRole("button", { name: "Clear choice" })).toBeNull();
    expect(
      generationSpec("billing-api", "v1_payments").classes[0].fields.find((f) => f.name === "method")?.issue?.choice,
    ).toBeNull();
  });
});

describe("a viewer", () => {
  beforeEach(() => {
    session.token = tokenWithRoles("viewer");
  });

  it("reads the problems, the choices and the job, but is offered no way to decide", async () => {
    specPage();

    await screen.findByRole("heading", { name: "billing_api.invoices" });
    openProblem("Invoice", "amount", "resolved");

    const amount = field("Invoice", "amount");
    expect(within(amount).getByText("Use this type")).toBeInTheDocument();
    expect(within(amount).getByText("as in show-invoice.rst")).toBeInTheDocument();
    expect(within(amount).getByText(/^chosen by valeriia · /)).toBeInTheDocument();
    // the tag that opened the problem is the only button left in the field
    expect(within(amount).getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "in review · PR 131" })).toBeInTheDocument();
  });

  it("reads why a resource cannot be generated, and is offered no Generate once nothing holds it", async () => {
    const { unmount } = specPage("/generation/billing-api/spec/v1/v1_payments");

    expect(await screen.findByText("confirm the layout first")).toBeInTheDocument();
    noGenerateButton();
    unmount();

    confirmResource("billing-api", "v1_payments", "valeriia");
    chooseType("billing-api", "v1_payments", "Payment", "method", "String", "valeriia");
    specPage("/generation/billing-api/spec/v1/v1_payments");

    await screen.findByRole("heading", { name: "billing_api.payments" });
    expect(within(field("Payment", "method")).getByTitle("String")).toBeInTheDocument();
    expect(screen.queryByText(/first$/)).toBeNull();
    noGenerateButton();
  });
});

describe("the spec of invoices v2 on the in-memory mock", () => {
  it("makes a custom action of an operation that is not base CRUD, names a class after a resource with none prepared, and asks for the layout first", async () => {
    specPage("/generation/billing-api/spec/v2/v2_invoices");

    expect(await screen.findByRole("heading", { name: "billing_api.invoices" })).toBeInTheDocument();
    // from the new docs and not confirmed yet
    expect(screen.getByText("new")).toBeInTheDocument();
    expect(
      screen.getByText("Generation spec · Python SDK · v2 · 2 operations · 1 base · 1 custom · 1 class"),
    ).toBeInTheDocument();

    const list = operation("List invoices (v2)");
    expect(within(list).getByText("base")).toBeInTheDocument();
    expect(within(list).getByText("GET")).toBeInTheDocument();
    expect(within(list).getByText("/v2/billing/invoices")).toBeInTheDocument();
    expect(within(list).getByText("invoices.list()")).toBeInTheDocument();
    const exportOp = operation("Export invoices as CSV");
    expect(within(exportOp).getByText("custom")).toBeInTheDocument();
    expect(within(exportOp).getByText("POST")).toBeInTheDocument();
    expect(within(exportOp).getByText("/v2/billing/invoices/export")).toBeInTheDocument();
    expect(within(exportOp).getByText("invoices.export()")).toBeInTheDocument();
    expect(within(exportOp).getByTitle("Open this document in the repository at the scanned commit")).toHaveAttribute(
      "href",
      "https://github.com/opentelekomcloud-docs/billing-api/blob/mockcommit/api-ref/source/v2/invoices/export-invoices.rst",
    );

    // no classes prepared for it, so the one the prototype falls back on: named after the resource, nothing to decide
    expect(within(cls("Invoice")).getByText("3 fields")).toBeInTheDocument();
    expect(within(cls("Invoice")).queryByText(/to decide/)).toBeNull();
    const id = field("Invoice", "id");
    expect(within(id).getByTitle("String")).toBeInTheDocument();
    expect(within(id).getByText("yes")).toBeInTheDocument();
    expect(within(id).getByText("Resource ID")).toBeInTheDocument();
    const name = field("Invoice", "name");
    expect(within(name).getByTitle("String")).toBeInTheDocument();
    expect(within(name).getByText("—")).toBeInTheDocument();
    expect(within(name).getByText("Human-readable name")).toBeInTheDocument();
    const createdAt = field("Invoice", "created_at");
    expect(within(createdAt).getByTitle("DateTime")).toBeInTheDocument();
    expect(within(createdAt).getByText("Creation timestamp")).toBeInTheDocument();
    for (const f of [id, name, createdAt]) {
      expect(f.firstElementChild).toHaveClass("bg-white");
      expect(within(f).queryByRole("button")).toBeNull();
    }

    // never generated: only the layout holds it
    expect(screen.queryByRole("link", { name: /in review|generating|merged|failed/ })).toBeNull();
    expect(generateButton()).toBeDisabled();
    expect(screen.getByText("confirm the layout first")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "edit layout" })).toHaveAttribute("href", "/generation/billing-api/layout");
    expect(screen.queryByText(/^decide the/)).toBeNull();
  });

  it("is offered for generation as soon as its layout is confirmed, and on Ansible modules waits on Python SDK", async () => {
    confirmResource("billing-api", "v2_invoices", "valeriia");
    const { unmount } = specPage("/generation/billing-api/spec/v2/v2_invoices?target=ansible");

    expect(await screen.findByText("waits on Python SDK")).toBeInTheDocument();
    expect(generateButton()).toHaveTextContent("Generate for Ansible modules");
    expect(generateButton()).toBeDisabled();
    unmount();

    specPage("/generation/billing-api/spec/v2/v2_invoices");

    expect(await screen.findByRole("heading", { name: "billing_api.invoices" })).toBeInTheDocument();
    expect(screen.getByText("confirmed")).toBeInTheDocument();
    expect(screen.queryByText(/first$/)).toBeNull();
    expect(generateButton()).toBeEnabled();

    fireEvent.click(generateButton());

    await waitFor(() =>
      expect(generationResources("billing-api").find((r) => r.id === "v2_invoices")?.jobs).toEqual({
        python: startedJob,
      }),
    );
    expectJustNow("billing-api", "v2_invoices");
  });
});

describe("the spec of addresses in customer-core on the in-memory mock", () => {
  it("makes base operations of a nested list and a PATCH on an item, names its class Address, and asks for the layout first", async () => {
    specPage("/generation/customer-core/spec/v1/c_addresses");

    expect(await screen.findByRole("heading", { name: "customer_core.addresses" })).toBeInTheDocument();
    expect(screen.getByText("new")).toBeInTheDocument();
    expect(
      screen.getByText("Generation spec · Python SDK · v1 · 2 operations · 2 base · 0 custom · 1 class"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "customer-core layout" })).toHaveAttribute(
      "href",
      "/generation/customer-core",
    );

    // a GET on a collection is a list, though the collection sits under a customer
    const list = operation("List addresses");
    expect(within(list).getByText("base")).toBeInTheDocument();
    expect(within(list).getByText("GET")).toBeInTheDocument();
    expect(within(list).getByText("/v1/customers/{customer_id}/addresses")).toBeInTheDocument();
    expect(within(list).getByText("addresses.list()")).toBeInTheDocument();
    expect(within(list).getByTitle("Open this document in the repository at the scanned commit")).toHaveAttribute(
      "href",
      "https://github.com/opentelekomcloud-docs/customer-core/blob/mockcommit/api-ref/source/addresses/list-addresses.rst",
    );
    // a PATCH on an item is an update, as a PUT is
    const update = operation("Update an address");
    expect(within(update).getByText("base")).toBeInTheDocument();
    expect(within(update).getByText("PATCH")).toHaveClass("text-amber-700");
    expect(within(update).getByText("/v1/customers/{customer_id}/addresses/{address_id}")).toBeInTheDocument();
    expect(within(update).getByText("addresses.update()")).toBeInTheDocument();
    expect(within(update).getByTitle("Open this document in the repository at the scanned commit")).toHaveAttribute(
      "href",
      "https://github.com/opentelekomcloud-docs/customer-core/blob/mockcommit/api-ref/source/addresses/update-address.rst",
    );

    // no classes prepared for it: the one named after the resource, "addresses" losing its "es"
    expect(screen.getAllByRole("region")).toHaveLength(1);
    expect(within(cls("Address")).getByText("3 fields")).toBeInTheDocument();
    expect(within(cls("Address")).queryByText(/to decide/)).toBeNull();
    for (const [name, type] of [
      ["id", "String"],
      ["name", "String"],
      ["created_at", "DateTime"],
    ] as const) {
      const f = field("Address", name);
      expect(within(f).getByTitle(type)).toBeInTheDocument();
      expect(f.firstElementChild).toHaveClass("bg-white");
      expect(within(f).queryByRole("button")).toBeNull();
    }

    // never generated: only the layout holds it
    expect(screen.queryByRole("link", { name: /in review|generating|merged|failed/ })).toBeNull();
    expect(generateButton()).toBeDisabled();
    expect(screen.getByText("confirm the layout first")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "edit layout" })).toHaveAttribute("href", "/generation/customer-core/layout");
    expect(screen.queryByText(/^decide the/)).toBeNull();
  });

  it("is offered for generation once its layout is confirmed, and its job puts customer-core in progress over the failed one", async () => {
    confirmResource("customer-core", "c_addresses", "valeriia");
    const { unmount } = specPage("/generation/customer-core/spec/v1/c_addresses?target=ansible");

    expect(await screen.findByText("waits on Python SDK")).toBeInTheDocument();
    expect(generateButton()).toHaveTextContent("Generate for Ansible modules");
    expect(generateButton()).toBeDisabled();
    unmount();

    specPage("/generation/customer-core/spec/v1/c_addresses");

    expect(await screen.findByRole("heading", { name: "customer_core.addresses" })).toBeInTheDocument();
    expect(screen.getByText("confirmed")).toBeInTheDocument();
    expect(screen.queryByText(/first$/)).toBeNull();

    fireEvent.click(generateButton());

    await waitFor(() =>
      expect(generationResources("customer-core").find((r) => r.id === "c_addresses")?.jobs).toEqual({
        python: startedJob,
      }),
    );
    expectJustNow("customer-core", "c_addresses");
    // the failed contacts is still failed; a running job ranks above it, and customers stays merged
    expect(generationResources("customer-core").find((r) => r.id === "c_contacts")?.jobs.python?.status).toBe("failed");
    expect(generationServices().find((s) => s.name === "customer-core")?.targets.python).toEqual({
      state: "in_progress",
      merged: 1,
      total: 3,
    });
  });
});

describe("the spec of subscriptions in notifications-hub on the in-memory mock", () => {
  it("makes base operations of a list and a create, names its class Subscription, and asks for the layout first", async () => {
    specPage("/generation/notifications-hub/spec/v1/n_subscriptions");

    expect(await screen.findByRole("heading", { name: "notifications_hub.subscriptions" })).toBeInTheDocument();
    // laid out by the scanner and not confirmed yet
    expect(screen.getByText("auto")).toBeInTheDocument();
    expect(
      screen.getByText("Generation spec · Python SDK · v1 · 2 operations · 2 base · 0 custom · 1 class"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "notifications-hub layout" })).toHaveAttribute(
      "href",
      "/generation/notifications-hub",
    );

    const list = operation("List subscriptions");
    expect(within(list).getByText("base")).toBeInTheDocument();
    expect(within(list).getByText("GET")).toBeInTheDocument();
    expect(within(list).getByText("/v1/notifications/subscriptions")).toBeInTheDocument();
    expect(within(list).getByText("subscriptions.list()")).toBeInTheDocument();
    expect(within(list).getByTitle("Open this document in the repository at the scanned commit")).toHaveAttribute(
      "href",
      "https://github.com/opentelekomcloud-docs/notifications-hub/blob/mockcommit/api-ref/source/subscriptions/list-subscriptions.rst",
    );
    // a POST on the collection is a create, though its title says subscribe
    const create = operation("Subscribe to a topic");
    expect(within(create).getByText("base")).toBeInTheDocument();
    expect(within(create).getByText("POST")).toBeInTheDocument();
    expect(within(create).getByText("/v1/notifications/subscriptions")).toBeInTheDocument();
    expect(within(create).getByText("subscriptions.create()")).toBeInTheDocument();
    expect(within(create).getByTitle("Open this document in the repository at the scanned commit")).toHaveAttribute(
      "href",
      "https://github.com/opentelekomcloud-docs/notifications-hub/blob/mockcommit/api-ref/source/subscriptions/create-subscription.rst",
    );

    // no classes prepared for it: the one named after the resource, "subscriptions" losing its "s"
    expect(screen.getAllByRole("region")).toHaveLength(1);
    expect(within(cls("Subscription")).getByText("3 fields")).toBeInTheDocument();
    expect(within(cls("Subscription")).queryByText(/to decide/)).toBeNull();
    for (const [name, type, req, description] of [
      ["id", "String", "yes", "Resource ID"],
      ["name", "String", "—", "Human-readable name"],
      ["created_at", "DateTime", "—", "Creation timestamp"],
    ] as const) {
      const f = field("Subscription", name);
      expect(within(f).getByTitle(type)).toBeInTheDocument();
      expect(within(f).getByText(req)).toBeInTheDocument();
      expect(within(f).getByText(description)).toBeInTheDocument();
      expect(f.firstElementChild).toHaveClass("bg-white");
      expect(within(f).queryByRole("button")).toBeNull();
    }

    // never generated: only the layout holds it, and topics' merged job is not its own
    expect(screen.queryByRole("link", { name: /in review|generating|merged|failed/ })).toBeNull();
    expect(generateButton()).toBeDisabled();
    expect(screen.getByText("confirm the layout first")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "edit layout" })).toHaveAttribute(
      "href",
      "/generation/notifications-hub/layout",
    );
    expect(screen.queryByText(/^decide the/)).toBeNull();
    expect(screen.queryByText(/Dependencies/)).toBeNull();
  });

  it("asks for the layout first on Ansible modules too, and waits on Python SDK once it is confirmed", async () => {
    const { unmount } = specPage("/generation/notifications-hub/spec/v1/n_subscriptions?target=ansible");

    expect(
      await screen.findByText("Generation spec · Ansible modules · v1 · 2 operations · 2 base · 0 custom · 1 class"),
    ).toBeInTheDocument();
    expect(screen.getByText("confirm the layout first")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "edit layout" })).toHaveAttribute(
      "href",
      "/generation/notifications-hub/layout?target=ansible",
    );
    expect(generateButton()).toHaveTextContent("Generate for Ansible modules");
    expect(generateButton()).toBeDisabled();
    unmount();

    confirmResource("notifications-hub", "n_subscriptions", "valeriia");
    specPage("/generation/notifications-hub/spec/v1/n_subscriptions?target=ansible");

    expect(await screen.findByText("waits on Python SDK")).toBeInTheDocument();
    expect(screen.getByText("confirmed")).toBeInTheDocument();
    expect(generateButton()).toBeDisabled();
    expect(screen.getByRole("link", { name: "notifications-hub layout" })).toHaveAttribute(
      "href",
      "/generation/notifications-hub?target=ansible",
    );
  });

  it("is offered for generation once its layout is confirmed, and its job puts notifications-hub in progress", async () => {
    confirmResource("notifications-hub", "n_subscriptions", "valeriia");
    specPage("/generation/notifications-hub/spec/v1/n_subscriptions");

    expect(await screen.findByRole("heading", { name: "notifications_hub.subscriptions" })).toBeInTheDocument();
    expect(screen.getByText("confirmed")).toBeInTheDocument();
    expect(screen.queryByText(/first$/)).toBeNull();

    fireEvent.click(generateButton());

    await waitFor(() =>
      expect(generationResources("notifications-hub").find((r) => r.id === "n_subscriptions")?.jobs).toEqual({
        python: startedJob,
      }),
    );
    expectJustNow("notifications-hub", "n_subscriptions");
    // topics stays merged; the running job takes the service out of Partial, the merged count stays
    expect(generationResources("notifications-hub").find((r) => r.id === "n_topics")?.jobs.python?.status).toBe("merged");
    expect(generationServices().find((s) => s.name === "notifications-hub")?.targets.python).toEqual({
      state: "in_progress",
      merged: 1,
      total: 2,
    });
  });
});

describe("other resources on the mock", () => {
  it("holds Generate for a resource whose layout is not confirmed, before its open fields, and leads to the layout", async () => {
    specPage("/generation/billing-api/spec/v1/v1_payments");

    expect(await screen.findByText("confirm the layout first")).toBeInTheDocument();
    expect(within(cls("Payment")).getByText("1 to decide")).toBeInTheDocument();
    expect(screen.queryByText(/^decide the/)).toBeNull();
    expect(generateButton()).toBeDisabled();
    expect(screen.getByRole("link", { name: "edit layout" })).toHaveAttribute("href", "/generation/billing-api/layout");
  });

  it("shows a merged resource with its type conflict decided before it was generated", async () => {
    specPage("/generation/customer-core/spec/v1/c_customers");

    expect(await screen.findByRole("heading", { name: "customer_core.customers" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "merged · PR 122" })).toHaveAttribute(
      "href",
      "/generation/customer-core/result/v1/c_customers",
    );
    expect(within(cls("Customer")).queryByText(/to decide/)).toBeNull();
    openProblem("Customer", "active", "resolved");
    expect(option("Customer", "active", "Boolean")).toHaveAttribute("aria-pressed", "true");
    expect(
      within(field("Customer", "active")).getByText(/^chosen by ivan · \d\d\/\d\d\/2026, \d\d:\d\d$/),
    ).toBeInTheDocument();
    expect(
      generationSpec("customer-core", "c_customers").classes[0].fields.find((f) => f.name === "active")?.issue?.choice,
    ).toEqual({ type: "Boolean", by: "ivan", at: "2026-08-04T10:05:00Z" });
  });

  it("shows a failed job in place of Generate, leading to its result", async () => {
    specPage("/generation/customer-core/spec/v1/c_contacts");

    expect(await screen.findByRole("heading", { name: "customer_core.contacts" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "failed" })).toHaveAttribute(
      "href",
      "/generation/customer-core/result/v1/c_contacts",
    );
    noGenerateButton();
    expect(screen.queryByText("confirm the layout first")).toBeNull();
  });

  it("is backed by a mock that refuses what the page would not offer, and keeps the job it would replace", () => {
    expect(() => startGeneration("billing-api", "v1_invoices", "python", "ada")).toThrow(
      "invoices is in review on Python SDK",
    );
    expect(generationResources("billing-api").find((r) => r.id === "v1_invoices")?.jobs.python).toEqual({
      id: 2088,
      status: "done",
      pr: 131,
      startedBy: "valeriia",
      startedAt: "2026-08-11T14:20:00Z",
      mergedBy: null,
      mergedAt: null,
      error: null,
    });
    expect(() => startGeneration("billing-api", "v2_invoices", "python", "ada")).toThrow(
      "invoices cannot be generated for Python SDK: its layout is not confirmed",
    );
    expect(() => startGeneration("billing-api", "v1_invoices", "ansible", "ada")).toThrow(
      "invoices cannot be generated for Ansible modules: it is not merged in Python SDK yet",
    );
    confirmResource("billing-api", "v1_payments", "valeriia");
    expect(() => startGeneration("billing-api", "v1_payments", "python", "ada")).toThrow(
      "payments cannot be generated: 1 field(s) still to decide",
    );
    chooseType("billing-api", "v1_payments", "Payment", "method", "String", "valeriia");
    expect(() => startGeneration("billing-api", "v1_payments", "python", "")).toThrow(
      "A generation has to record who starts it",
    );
    expect(generationResources("billing-api").find((r) => r.id === "v1_payments")?.jobs).toEqual({});
  });

  it("does not open a resource the service does not have, nor one under another version", async () => {
    const { unmount } = specPage("/generation/billing-api/spec/v1/v9_nothing");

    expect(await screen.findByText("Page not found.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "billing-api layout" })).toHaveAttribute("href", "/generation/billing-api");
    unmount();

    specPage("/generation/billing-api/spec/v2/v1_invoices");
    expect(await screen.findByText("Page not found.")).toBeInTheDocument();
  });

  it("does not open a service that is not in Generation", async () => {
    specPage("/generation/sms-gateway/spec/v1/v1_invoices");

    expect(await screen.findByText("Page not found.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "All services" })).toHaveAttribute("href", "/generation");
  });
});

describe("the way in and out", () => {
  /** The list, the card, the layout and the spec under their own routes, so each can be left for the next. */
  function panel(path: string) {
    return renderPage(
      <>
        <Routes>
          <Route path="generation" element={<GenerationListPage />} />
          <Route path="generation/:name" element={<GenerationServicePage />} />
          <Route path="generation/:name/layout" element={<GenerationLayoutPage />} />
          <Route path="generation/:name/spec/:version/:resource" element={<GenerationSpecPage />} />
        </Routes>
        <Location />
      </>,
      { path, route: "*", seed: MOCK },
    );
  }

  /* The editor confirms on the server, while the card and the spec still read the mock (TODO(#150)): each resource is confirmed on the mock, where the card reads it. */

  it("opens confirmed payments from the card, decides its field and starts the generation", async () => {
    confirmResource("billing-api", "v1_payments", "valeriia");
    panel("/generation/billing-api");

    fireEvent.click(await screen.findByRole("link", { name: "Generate" }));

    expect(location()).toBe("/generation/billing-api/spec/v1/v1_payments");
    expect(await screen.findByRole("heading", { name: "billing_api.payments" })).toBeInTheDocument();
    expect(
      screen.getByText("Generation spec · Python SDK · v1 · 3 operations · 3 base · 0 custom · 1 class"),
    ).toBeInTheDocument();
    expect(generateButton()).toBeDisabled();
    expect(screen.getByText("decide the highlighted field first")).toBeInTheDocument();

    openProblem("Payment", "method", "unknown type");
    fireEvent.click(option("Payment", "method", "Enum[PaymentMethod]"));
    await within(field("Payment", "method")).findByRole("button", { name: "resolved" });
    fireEvent.click(generateButton());

    await waitFor(() => expect(location()).toBe("/generation/billing-api/result/v1/v1_payments"));
    expect(generationResources("billing-api").find((r) => r.id === "v1_payments")?.jobs.python).toEqual(startedJob);
    expectJustNow("billing-api", "v1_payments");
  });

  it("opens confirmed invoices v2 from the card and starts the generation with nothing to decide", async () => {
    confirmResource("billing-api", "v2_invoices", "valeriia");
    panel("/generation/billing-api");

    fireEvent.click(await screen.findByRole("link", { name: "Generate" }));

    expect(location()).toBe("/generation/billing-api/spec/v2/v2_invoices");
    expect(
      await screen.findByText("Generation spec · Python SDK · v2 · 2 operations · 1 base · 1 custom · 1 class"),
    ).toBeInTheDocument();
    expect(generateButton()).toBeEnabled();
    fireEvent.click(generateButton());

    await waitFor(() => expect(location()).toBe("/generation/billing-api/result/v2/v2_invoices"));
    expect(generationResources("billing-api").find((r) => r.id === "v2_invoices")?.jobs.python).toEqual(startedJob);
  });

  it("opens confirmed addresses in customer-core from the card and starts the generation", async () => {
    confirmResource("customer-core", "c_addresses", "valeriia");
    panel("/generation/customer-core");

    // the only Generate on the card: customers is merged and contacts failed
    fireEvent.click(await screen.findByRole("link", { name: "Generate" }));

    expect(location()).toBe("/generation/customer-core/spec/v1/c_addresses");
    expect(await screen.findByRole("heading", { name: "customer_core.addresses" })).toBeInTheDocument();
    expect(
      screen.getByText("Generation spec · Python SDK · v1 · 2 operations · 2 base · 0 custom · 1 class"),
    ).toBeInTheDocument();
    expect(generateButton()).toBeEnabled();
    fireEvent.click(generateButton());

    await waitFor(() => expect(location()).toBe("/generation/customer-core/result/v1/c_addresses"));
    expect(generationResources("customer-core").find((r) => r.id === "c_addresses")?.jobs.python).toEqual(startedJob);
  });

  it("opens confirmed subscriptions in notifications-hub from the card and starts the generation", async () => {
    confirmResource("notifications-hub", "n_subscriptions", "valeriia");
    panel("/generation/notifications-hub");

    // the only Generate on the card: topics shows its merged job
    fireEvent.click(await screen.findByRole("link", { name: "Generate" }));

    expect(location()).toBe("/generation/notifications-hub/spec/v1/n_subscriptions");
    expect(await screen.findByRole("heading", { name: "notifications_hub.subscriptions" })).toBeInTheDocument();
    expect(
      screen.getByText("Generation spec · Python SDK · v1 · 2 operations · 2 base · 0 custom · 1 class"),
    ).toBeInTheDocument();
    expect(generateButton()).toBeEnabled();
    fireEvent.click(generateButton());

    await waitFor(() => expect(location()).toBe("/generation/notifications-hub/result/v1/n_subscriptions"));
    expect(generationResources("notifications-hub").find((r) => r.id === "n_subscriptions")?.jobs.python).toEqual(
      startedJob,
    );
  });

  it("leads back to the card", async () => {
    panel("/generation/billing-api/spec/v1/v1_invoices");

    fireEvent.click(await screen.findByRole("link", { name: "billing-api layout" }));

    expect(location()).toBe("/generation/billing-api");
    expect(await screen.findByRole("link", { name: "in review · PR 131" })).toBeInTheDocument();
  });

  it("carries the list's chip and search from the card into the spec, and back", async () => {
    confirmResource("billing-api", "v1_payments", "valeriia");
    panel("/generation?filter=review");

    fireEvent.change(await screen.findByPlaceholderText("Filter services…"), { target: { value: "billing" } });
    await waitFor(() => expect(location()).toBe("/generation?filter=review&q=billing"));
    fireEvent.click(screen.getByText("billing-api"));
    fireEvent.click(await screen.findByRole("link", { name: "Generate" }));
    fireEvent.click(await screen.findByRole("link", { name: "billing-api layout" }));

    expect(location()).toBe("/generation/billing-api");
    expect(await screen.findByRole("link", { name: "All services" })).toHaveAttribute(
      "href",
      "/generation?filter=review&q=billing",
    );
  });
});

describe("with the result page switched off (ADR-0086)", () => {
  afterEach(() => {
    flags.showGenResult = true;
  });

  it("stays on the spec after Generate, with the job in its place and no way to a result", async () => {
    flags.showGenResult = false;
    confirmResource("billing-api", "v2_invoices", "valeriia");
    specPage("/generation/billing-api/spec/v2/v2_invoices");

    fireEvent.click(await screen.findByRole("button", { name: "Generate for Python SDK" }));

    expect(await screen.findByText("generating")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "generating" })).toBeNull();
    expect(location()).toBe("/generation/billing-api/spec/v2/v2_invoices");
  });
});

describe("the spec of a resource of the stored layout (ISS-0074, ISS-0081)", () => {
  const SPEC = "/api/generation/services/billing-api/spec/v1/7";
  const PATH = "/generation/billing-api/spec/v1/7";
  const confirmed = (name = "invoices") => ({ name, confirmed: true, operations: [], classes: [] });
  const unconfirmed = { name: "invoices", confirmed: false, operations: null, classes: null };

  beforeEach(() => {
    flags.showGenJobs = false;
  });

  function serverSpecPage(answers: Record<string, unknown>, path = PATH, extra?: ReactNode) {
    const api = backend(answers);
    const page = (
      <>
        <GenerationSpecPage />
        {extra}
      </>
    );
    return { ...renderPage(page, { path, route: "/generation/:name/spec/:version/:resource" }), api };
  }

  function GoTo({ to }: { to: string }) {
    const navigate = useNavigate();
    return (
      <button type="button" onClick={() => navigate(to)}>
        go
      </button>
    );
  }

  it("reads the spec from the server alone, in its two sections (ADR-0088)", async () => {
    const { api } = serverSpecPage({ [SPEC]: confirmed() });

    expect(await screen.findByRole("heading", { name: "billing_api.invoices" })).toBeInTheDocument();
    expect(
      screen.getByText("Generation spec · Python SDK · v1 · 0 operations · 0 base · 0 custom · 0 classes"),
    ).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Operations" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Entities" })).toBeInTheDocument();
    expect(api.calls(SPEC)).toBe(1);
    expect(api.calls("/api/generation/services/billing-api/layout")).toBe(0);
    // nothing of the mock's generation
    expect(screen.queryByRole("button", { name: /^Generate/ })).toBeNull();
  });

  it("shows a viewer each operation with its kind, endpoint, SDK call and document, and counts the kinds", async () => {
    session.token = tokenWithRoles("viewer");
    const operation = (path: string, kind: string, name: string | null, method: string, uri: string, missing_name: string | null = null) => ({
      path,
      kind,
      name,
      missing_name,
      edited: true,
      method,
      uri,
      title: path,
      source_url: `https://github.com/opentelekomcloud-docs/billing-api/blob/abc/${path}`,
    });
    serverSpecPage({
      [SPEC]: {
        ...confirmed(),
        operations: [
          operation("list.rst", "list", "list", "GET", "/v1/invoices"),
          operation("export.rst", "custom", "export", "POST", "/v1/invoices/export"),
          operation("root.rst", "custom", null, "GET", "/v1", "no_segment"),
        ],
      },
    });

    const list = await screen.findByRole("group", { name: "list.rst" });
    expect(within(list).getByText("base")).toBeInTheDocument();
    expect(within(list).getByText("invoices.list()")).toBeInTheDocument();
    expect(within(list).getByText("/v1/invoices")).toBeInTheDocument();
    expect(within(list).getByRole("link")).toHaveAttribute(
      "href",
      "https://github.com/opentelekomcloud-docs/billing-api/blob/abc/list.rst",
    );
    expect(within(screen.getByRole("group", { name: "export.rst" })).getByText("custom")).toBeInTheDocument();
    expect(
      within(screen.getByRole("group", { name: "root.rst" })).getByText("— nothing in the URI to name it by"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Generation spec · Python SDK · v1 · 3 operations · 1 base · 2 custom · 0 classes"),
    ).toBeInTheDocument();
  });

  it("asks the server again with each poll, and shows what changed", async () => {
    const answers: Record<string, unknown> = { [SPEC]: confirmed() };
    const { client, api } = serverSpecPage(answers);
    expect(await screen.findByRole("heading", { name: "billing_api.invoices" })).toBeInTheDocument();

    answers[SPEC] = confirmed("bills");
    await pollAgain(client, keys.genSpec("billing-api", "v1", 7));

    expect(await screen.findByRole("heading", { name: "billing_api.bills" })).toBeInTheDocument();
    expect(api.calls(SPEC)).toBe(2);
  });

  it("shows a spec that failed to load as a failure with Retry, and Retry asks again", async () => {
    const answers: Record<string, unknown> = { [SPEC]: FAILED };
    serverSpecPage(answers);

    expect(await screen.findByText("Failed to load service")).toBeInTheDocument();

    answers[SPEC] = confirmed();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("heading", { name: "billing_api.invoices" })).toBeInTheDocument();
  });

  it("shows a refresh that failed as a failure with Retry, not the spec before it (ADR-0081)", async () => {
    const answers: Record<string, unknown> = { [SPEC]: confirmed() };
    const { client } = serverSpecPage(answers);
    expect(await screen.findByRole("heading", { name: "billing_api.invoices" })).toBeInTheDocument();

    answers[SPEC] = FAILED;
    await pollAgain(client, keys.genSpec("billing-api", "v1", 7));

    expect(await screen.findByText("Failed to load service")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "billing_api.invoices" })).toBeNull();
  });

  it("does not open a resource the server does not have in this version", async () => {
    serverSpecPage({ [SPEC]: NOT_FOUND });

    expect(await screen.findByText("Page not found.")).toBeInTheDocument();
  });

  it("asks the server again when the address moves to another version of the same id", async () => {
    const V2 = "/api/generation/services/billing-api/spec/v2/7";
    const { api } = serverSpecPage({ [SPEC]: confirmed(), [V2]: NOT_FOUND }, PATH, <GoTo to="/generation/billing-api/spec/v2/7" />);
    expect(await screen.findByRole("heading", { name: "billing_api.invoices" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "go" }));

    expect(await screen.findByText("Page not found.")).toBeInTheDocument();
    expect(api.calls(V2)).toBe(1);
  });

  it("does not ask the server for an address that names no numeric id", async () => {
    const { api } = serverSpecPage({}, "/generation/billing-api/spec/v1/v1_invoices");

    expect(await screen.findByText("Page not found.")).toBeInTheDocument();
    expect(api.calls("/api/generation/services/billing-api/spec/v1/v1_invoices")).toBe(0);
  });

  it("says an unconfirmed resource is not confirmed, and leads to the layout editor (ADR-0087)", async () => {
    serverSpecPage({ [SPEC]: unconfirmed });

    expect(await screen.findByText("Resource not confirmed")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Edit layout" })).toHaveAttribute("href", "/generation/billing-api/layout");
    expect(screen.queryByRole("region", { name: "Operations" })).toBeNull();
  });

  it("leads a viewer to the layout to view it, and the layout opens read-only (ADR-0133)", async () => {
    session.token = tokenWithRoles("viewer");
    const invoices = { id: 7, name: "invoices", confirmed_by: null, confirmed_at: null, endpoints: [endpoint({ id: 1 }, "billing-api")] };
    backend({
      [SPEC]: unconfirmed,
      "/api/generation/services": generationList("billing-api"),
      "/api/generation/services/billing-api/layout": layout({
        versions: [{ api_version: "v1", resources: [invoices], unassigned: [] }],
      }),
    });
    renderPage(
      <>
        <Routes>
          <Route path="generation/:name/spec/:version/:resource" element={<GenerationSpecPage />} />
          <Route path="generation/:name/layout" element={<GenerationLayoutPage />} />
        </Routes>
        <Location />
      </>,
      { path: PATH, route: "*" },
    );

    expect(await screen.findByText("Resource not confirmed")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Edit layout" })).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "View layout" }));

    const v1 = await screen.findByRole("region", { name: "v1" });
    expect(location()).toBe("/generation/billing-api/layout");
    expect(within(within(v1).getByRole("group", { name: "invoices" })).getByText("layout not confirmed yet")).toBeInTheDocument();
    for (const name of ["Rename resource", "New resource", "Confirm layout"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(document.querySelectorAll('[draggable="true"]')).toHaveLength(0);
    // one row, not to be dragged; its name is a link that is never dragged either
    expect(document.querySelectorAll('div[draggable="false"]')).toHaveLength(1);
  });

  it("says Ansible modules is not connected, and leads back to the service page (ADR-0107)", async () => {
    serverSpecPage({ [SPEC]: confirmed() }, `${PATH}?target=ansible`);

    expect(await screen.findByText("Ansible modules not connected yet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open the service page" })).toHaveAttribute(
      "href",
      "/generation/billing-api?target=ansible",
    );
    expect(screen.queryByRole("region", { name: "Operations" })).toBeNull();
  });

  it("puts a missing resource before an unconfirmed one, and that before a target not connected", async () => {
    const answers: Record<string, unknown> = { [SPEC]: unconfirmed };
    const { client } = serverSpecPage(answers, `${PATH}?target=ansible`);
    expect(await screen.findByText("Resource not confirmed")).toBeInTheDocument();

    answers[SPEC] = NOT_FOUND;
    await pollAgain(client, keys.genSpec("billing-api", "v1", 7));

    expect(await screen.findByText("Page not found.")).toBeInTheDocument();
  });

  it("turns into the screen a direct address shows once a refresh finds the confirmation gone", async () => {
    const answers: Record<string, unknown> = { [SPEC]: confirmed() };
    const { client } = serverSpecPage(answers);
    expect(await screen.findByRole("heading", { name: "billing_api.invoices" })).toBeInTheDocument();

    answers[SPEC] = unconfirmed;
    await pollAgain(client, keys.genSpec("billing-api", "v1", 7));

    expect(await screen.findByText("Resource not confirmed")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "billing_api.invoices" })).toBeNull();
  });

  it("turns into PageNotFound once the layout is grouped again and its resource id is gone (ADR-0136, ADR-0087)", async () => {
    const answers: Record<string, unknown> = { [SPEC]: confirmed() };
    const { client } = serverSpecPage(answers);
    expect(await screen.findByRole("heading", { name: "billing_api.invoices" })).toBeInTheDocument();

    answers[SPEC] = NOT_FOUND;
    await pollAgain(client, keys.genSpec("billing-api", "v1", 7));

    expect(await screen.findByText("Page not found.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "billing_api.invoices" })).toBeNull();
  });
});

describe("editing the kind and the method name of an operation (ISS-0145)", () => {
  const SPEC = "/api/generation/services/billing-api/spec/v1/7";
  const EDIT = `${SPEC}/operations`;
  const KEY = keys.genSpec("billing-api", "v1", 7);

  beforeEach(() => {
    flags.showGenJobs = false;
  });

  const operation = (path: string, over: object = {}) => ({
    path,
    kind: "list",
    name: path.replace(".rst", ""),
    missing_name: null,
    edited: false,
    method: "GET",
    uri: `/v1/${path}`,
    title: path,
    source_url: `https://github.com/opentelekomcloud-docs/billing-api/blob/abc/${path}`,
    ...over,
  });
  const LIST = operation("list.rst");
  const EXPORT = operation("export.rst", { kind: "custom", method: "POST" });
  const spec = (...operations: object[]) => ({ name: "invoices", confirmed: true, operations, classes: [] });
  const INVALID = () =>
    new Response(JSON.stringify({ error: { code: "validation_error", message: "Request validation failed" } }), { status: 422 });

  async function editPage(answers: Record<string, unknown>, client?: ReturnType<typeof createQueryClient>) {
    const sent = backend(answers);
    const page = renderPage(
      <>
        <FailedOperationEdits />
        <Routes>
          <Route path="generation/:name/spec/:version/:resource" element={<GenerationSpecPage />} />
          <Route path="*" element={<p>another page</p>} />
        </Routes>
      </>,
      { path: "/generation/billing-api/spec/v1/7", route: "*", client },
    );
    await screen.findByRole("heading", { name: "billing_api.invoices" });
    return { api: sent, client: page.client };
  }

  const row = (path: string) => screen.getByRole("group", { name: path });
  const field = (path: string) => screen.getByRole<HTMLInputElement>("textbox", { name: `SDK method name of ${path}` });
  const kind = (path: string, name: string) => within(row(path)).getByRole("button", { name });
  const type = (path: string, value: string) => fireEvent.change(field(path), { target: { value } });
  const enter = (path: string) => fireEvent.keyDown(field(path), { key: "Enter" });

  it("gives a worker the kind and the name of each operation, the name empty where there is none (ADR-0139)", async () => {
    await editPage({ [SPEC]: spec(LIST, operation("root.rst", { kind: "custom", name: null, missing_name: "no_segment" })) });

    expect(kind("list.rst", "base")).toHaveAttribute("aria-pressed", "true");
    expect(kind("list.rst", "custom")).toHaveAttribute("aria-pressed", "false");
    expect(field("list.rst")).toHaveValue("list");
    expect(field("root.rst")).toHaveValue("");
    expect(within(row("root.rst")).getByText("— nothing in the URI to name it by")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save/i })).toBeNull();
  });

  it("gives a viewer no control (ADR-0133)", async () => {
    session.token = tokenWithRoles("viewer");
    await editPage({ [SPEC]: spec(LIST) });

    expect(screen.getByText("invoices.list()")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(within(row("list.rst")).queryByRole("button")).toBeNull();
  });

  it("saves the kind as soon as it is chosen, of that operation alone, and shows the answer", async () => {
    const { api } = await editPage({ [SPEC]: spec(LIST, EXPORT), [EDIT]: spec({ ...LIST, kind: "custom" }, EXPORT) });

    fireEvent.click(kind("list.rst", "base"));
    fireEvent.click(kind("list.rst", "custom"));
    fireEvent.click(kind("list.rst", "custom"));

    await waitFor(() => expect(kind("list.rst", "custom")).toHaveAttribute("aria-pressed", "true"));
    expect(api.sent(EDIT)).toEqual([{ path: "list.rst", kind: "custom" }]);
    expect(field("list.rst")).toHaveValue("list");
    expect(screen.getByText(/2 operations · 0 base · 2 custom/)).toBeInTheDocument();
    expect(api.calls(SPEC)).toBe(1);
  });

  it("sends a name once for Enter and the focus loss after it, and keeps it in a locked field meanwhile", async () => {
    const answer = later();
    const { api } = await editPage({ [SPEC]: spec(LIST), [EDIT]: answer.arrived });

    type("list.rst", " search ");
    enter("list.rst");
    enter("list.rst");
    fireEvent.blur(field("list.rst"));

    expect(field("list.rst")).toHaveAttribute("readonly");
    expect(field("list.rst")).toHaveValue(" search ");
    expect(screen.getByRole("img", { name: "Saving…" })).toBeInTheDocument();
    answer.send(spec({ ...LIST, name: "search" }));

    await waitFor(() => expect(field("list.rst")).not.toHaveAttribute("readonly"));
    expect(field("list.rst")).toHaveValue("search");
    fireEvent.blur(field("list.rst"));
    expect(api.sent(EDIT)).toEqual([{ path: "list.rst", name: "search" }]);
  });

  it("saves the name when the field loses the focus, and sends none that is the saved one or dropped with Escape", async () => {
    const { api } = await editPage({ [SPEC]: spec(LIST), [EDIT]: spec({ ...LIST, name: "search" }) });

    fireEvent.blur(field("list.rst"));
    type("list.rst", "list ");
    fireEvent.blur(field("list.rst"));
    expect(field("list.rst")).toHaveValue("list");
    type("list.rst", "other");
    fireEvent.keyDown(field("list.rst"), { key: "Escape" });
    expect(field("list.rst")).toHaveValue("list");
    fireEvent.blur(field("list.rst"));
    expect(api.calls(EDIT)).toBe(0);

    type("list.rst", "search");
    fireEvent.blur(field("list.rst"));

    await waitFor(() => expect(field("list.rst")).toHaveValue("search"));
    expect(api.sent(EDIT)).toEqual([{ path: "list.rst", name: "search" }]);
  });

  it("goes back to the saved name when the server refuses one, and says why until dismissed", async () => {
    await editPage({ [SPEC]: spec(LIST), [EDIT]: INVALID });

    type("list.rst", "class");
    enter("list.rst");

    const banner = (await screen.findByText("Method name not saved")).closest<HTMLElement>("[role=status]")!;
    expect(banner).toHaveTextContent("“class” is not allowed for billing-api · list.rst.");
    expect(field("list.rst")).toHaveValue("list");
    fireEvent.click(within(banner).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByText("Method name not saved")).toBeNull());
  });

  it("keeps the typed name when the save failed for another reason, and sends it again", async () => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST), [EDIT]: FAILED };
    const { api } = await editPage(answers);

    type("list.rst", "search");
    enter("list.rst");

    expect(await screen.findByText("That did not go through")).toBeInTheDocument();
    expect(field("list.rst")).toHaveValue("search");
    expect(field("list.rst")).not.toHaveAttribute("readonly");
    answers[EDIT] = spec({ ...LIST, name: "search" });
    enter("list.rst");

    await waitFor(() => expect(screen.queryByText("That did not go through")).toBeNull());
    await waitFor(() => expect(api.calls(EDIT)).toBe(2));
    expect(field("list.rst")).toHaveValue("search");
  });

  it("takes a save whose answer was lost for saved once the spec is read back", async () => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST) };
    answers[EDIT] = () => {
      answers[SPEC] = spec({ ...LIST, name: "search" });
      return FAILED;
    };
    const { api } = await editPage(answers);

    type("list.rst", "search");
    enter("list.rst");
    await waitFor(() => expect(api.calls(SPEC)).toBe(2));
    await screen.findByText("That did not go through");

    expect(screen.queryByText("Data changed")).toBeNull();
    fireEvent.blur(field("list.rst"));
    expect(api.calls(EDIT)).toBe(1);
  });

  it("saves a typed name first and then the kind clicked next to it, one after the other", async () => {
    const first = later();
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST), [EDIT]: first.arrived };
    const { api } = await editPage(answers);

    type("list.rst", "search");
    fireEvent.blur(field("list.rst"));
    fireEvent.click(kind("list.rst", "custom"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.sent(EDIT)).toEqual([{ path: "list.rst", name: "search" }]);

    answers[EDIT] = spec({ ...LIST, name: "search", kind: "custom" });
    first.send(spec({ ...LIST, name: "search" }));

    await waitFor(() => expect(kind("list.rst", "custom")).toHaveAttribute("aria-pressed", "true"));
    expect(api.sent(EDIT)).toEqual([
      { path: "list.rst", name: "search" },
      { path: "list.rst", kind: "custom" },
    ]);
    expect(field("list.rst")).toHaveValue("search");
  });

  it("saves the kind although the name typed next to it is refused, and still says so (ADR-0122)", async () => {
    let request = 0;
    await editPage({
      [SPEC]: spec(LIST),
      [EDIT]: () => (request++ === 0 ? INVALID() : spec({ ...LIST, kind: "custom" })),
    });

    type("list.rst", "class");
    fireEvent.blur(field("list.rst"));
    fireEvent.click(kind("list.rst", "custom"));

    await waitFor(() => expect(kind("list.rst", "custom")).toHaveAttribute("aria-pressed", "true"));
    expect(field("list.rst")).toHaveValue("list");
    expect(screen.getByText("Method name not saved")).toBeInTheDocument();
  });

  it("still says a name was refused when the refusal came before the kind clicked next to it was sent", async () => {
    let request = 0;
    await editPage({
      [SPEC]: spec(LIST),
      [EDIT]: () => (request++ === 0 ? INVALID() : spec({ ...LIST, kind: "custom" })),
    });

    type("list.rst", "class");
    fireEvent.blur(field("list.rst"));
    await screen.findByText("Method name not saved");
    fireEvent.click(kind("list.rst", "custom"));

    await waitFor(() => expect(kind("list.rst", "custom")).toHaveAttribute("aria-pressed", "true"));
    expect(screen.getByText("Method name not saved")).toBeInTheDocument();
  });

  it.each([
    ["before", ["name", "kind"]],
    ["after", ["kind", "name"]],
  ])("does not take the user's own kind for someone else's change when a name sent %s it failed", async (_when, order) => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST) };
    const queue = order.map((what) => (what === "name" ? FAILED : spec({ ...LIST, kind: "custom" })));
    answers[EDIT] = () => {
      if (queue.length <= order.length && queue[0] !== FAILED) answers[SPEC] = spec({ ...LIST, kind: "custom" });
      return queue.shift();
    };
    const { client } = await editPage(answers);

    const steps: Record<string, () => void> = {
      name: () => {
        type("list.rst", "search");
        fireEvent.blur(field("list.rst"));
      },
      kind: () => fireEvent.click(kind("list.rst", "custom")),
    };
    for (const what of order) steps[what]();

    await waitFor(() => expect(kind("list.rst", "custom")).toHaveAttribute("aria-pressed", "true"));
    await screen.findByText("That did not go through");
    await pollAgain(client, KEY);
    expect(field("list.rst")).toHaveValue("search");
    expect(screen.queryByText("Data changed")).toBeNull();
  });

  it("shows the server's refusal of a kind, and keeps the old one", async () => {
    await editPage({ [SPEC]: spec(EXPORT), [EDIT]: CONFLICT });

    fireEvent.click(kind("export.rst", "base"));

    expect(await screen.findByText("That could not be done right now")).toBeInTheDocument();
    expect(screen.getByText("billing-api · export.rst (base): already there")).toBeInTheDocument();
    expect(kind("export.rst", "custom")).toHaveAttribute("aria-pressed", "true");
  });

  it("says an operation is gone when the server no longer has it", async () => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST, EXPORT), [EDIT]: NOT_FOUND };
    await editPage(answers);
    answers[SPEC] = spec(EXPORT);

    type("list.rst", "search");
    enter("list.rst");

    expect(await screen.findByText("That is no longer there on the service")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("group", { name: "list.rst" })).toBeNull());
  });

  it("does not let a read from before the edit land over its answer", async () => {
    const old = later();
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST), [EDIT]: spec({ ...LIST, name: "search" }) };
    const { client } = await editPage(answers);
    answers[SPEC] = old.arrived;
    await pollAgain(client, KEY);

    type("list.rst", "search");
    enter("list.rst");
    await waitFor(() => expect(field("list.rst")).not.toHaveAttribute("readonly"));
    old.send(spec(LIST));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(field("list.rst")).toHaveValue("search");
  });

  it("keeps a name being typed through a refresh, and shows a change of another operation at once (ADR-0126)", async () => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST, EXPORT) };
    const { client } = await editPage(answers);
    type("list.rst", "sea");

    answers[SPEC] = spec({ ...EXPORT, name: "dump" }, { ...LIST, source_url: "https://github.com/next" });
    await pollAgain(client, KEY);

    expect(field("export.rst")).toHaveValue("dump");
    expect(field("list.rst")).toHaveValue("sea");
    expect(screen.queryByText("Data changed")).toBeNull();
  });

  describe("with the operation changed by someone else under a typed name (ADR-0158)", () => {
    async function changedPage() {
      const answers: Record<string, unknown> = { [SPEC]: spec(LIST), [EDIT]: spec({ ...LIST, name: "search" }) };
      const page = await editPage(answers);
      type("list.rst", "search");
      answers[SPEC] = spec({ ...LIST, name: "theirs", kind: "custom" });
      await pollAgain(page.client, KEY);
      expect(await screen.findByText("Data changed")).toBeInTheDocument();
      return page;
    }

    it("keeps the row as it was, and Refresh drops the name without saving it", async () => {
      const { api } = await changedPage();
      expect(field("list.rst")).toHaveValue("search");
      expect(kind("list.rst", "base")).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(kind("list.rst", "custom"));

      fireEvent.blur(field("list.rst"));
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

      await waitFor(() => expect(field("list.rst")).toHaveValue("theirs"));
      expect(kind("list.rst", "custom")).toHaveAttribute("aria-pressed", "true");
      expect(screen.queryByText("Data changed")).toBeNull();
      expect(api.calls(EDIT)).toBe(0);
    });

    it("asks before saving: Enter leads to Save my name, which saves it", async () => {
      const { api } = await changedPage();

      enter("list.rst");
      const save = screen.getByRole("button", { name: "Save my name" });
      expect(save).toHaveFocus();
      expect(api.calls(EDIT)).toBe(0);
      fireEvent.click(save);

      await waitFor(() => expect(screen.queryByText("Data changed")).toBeNull());
      await waitFor(() => expect(field("list.rst")).not.toHaveAttribute("readonly"));
      expect(field("list.rst")).toHaveValue("search");
      expect(api.sent(EDIT)).toEqual([{ path: "list.rst", name: "search" }]);
    });
  });

  it.each([
    ["the resource is gone", NOT_FOUND, "Page not found."],
    ["its confirmation is gone", { name: "invoices", confirmed: false, operations: null, classes: null }, "Resource not confirmed"],
    ["the operation is gone", spec(EXPORT), "billing_api.invoices"],
  ])("keeps the page with a typed name when %s, until Refresh", async (_what, answer, after) => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST, EXPORT) };
    const { client, api } = await editPage(answers);
    type("list.rst", "search");

    answers[SPEC] = answer;
    await pollAgain(client, KEY);

    expect(await screen.findByText("Data changed")).toBeInTheDocument();
    expect(field("list.rst")).toHaveValue("search");
    expect(screen.queryByRole("button", { name: "Save my name" })).toBeNull();
    enter("list.rst");
    fireEvent.blur(field("list.rst"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    await waitFor(() => expect(screen.queryByRole("group", { name: "list.rst" })).toBeNull());
    expect(await screen.findByText(after)).toBeInTheDocument();
    expect(api.calls(EDIT)).toBe(0);
  });

  it("keeps a typed name with a warning next to it when the refresh failed, and the page fails once it is dropped (ADR-0081)", async () => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST, EXPORT) };
    const { client } = await editPage(answers);
    type("list.rst", "search");

    answers[SPEC] = FAILED;
    await pollAgain(client, KEY);

    const warning = await alertNamed("Could not refresh this specification. Your unsaved name is kept.");
    expect(row("list.rst")).toContainElement(warning);
    expect(field("list.rst")).toHaveValue("search");
    answers[SPEC] = spec(LIST, EXPORT);
    fireEvent.click(within(warning).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(/Your unsaved name is kept/)).toBeNull());
    expect(field("list.rst")).toHaveValue("search");

    answers[SPEC] = FAILED;
    await pollAgain(client, KEY);
    fireEvent.keyDown(field("list.rst"), { key: "Escape" });
    expect(await screen.findByText("Failed to load service")).toBeInTheDocument();
  });

  it("shows what is saved in one row while the page holds a name of an operation that is gone", async () => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST, EXPORT) };
    const { client } = await editPage(answers);
    type("list.rst", "search");
    answers[SPEC] = spec(EXPORT);
    await pollAgain(client, KEY);

    answers[EDIT] = spec({ ...EXPORT, name: "dump" });
    type("export.rst", "dump");
    enter("export.rst");
    await waitFor(() => expect(field("export.rst")).not.toHaveAttribute("readonly"));
    expect(field("export.rst")).toHaveValue("dump");
    answers[EDIT] = spec({ ...EXPORT, name: "dump", kind: "create" });
    fireEvent.click(kind("export.rst", "base"));

    await waitFor(() => expect(kind("export.rst", "base")).toHaveAttribute("aria-pressed", "true"));
    expect(field("list.rst")).toHaveValue("search");
    expect(screen.getByText("Data changed")).toBeInTheDocument();
  });

  it("goes on showing the service after names typed in two operations that are gone are dropped", async () => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST, EXPORT) };
    const { client } = await editPage(answers);
    type("list.rst", "search");
    answers[SPEC] = spec(operation("other.rst"));
    await pollAgain(client, KEY);
    await screen.findByText("Data changed");

    type("export.rst", "dump");
    fireEvent.click(within(row("list.rst")).getByRole("button", { name: "Refresh" }));
    expect(field("export.rst")).toHaveValue("dump");
    fireEvent.click(within(row("export.rst")).getByRole("button", { name: "Refresh" }));

    await waitFor(() => expect(screen.queryByRole("group", { name: "export.rst" })).toBeNull());
    answers[SPEC] = spec(operation("other.rst"), operation("new.rst"));
    await pollAgain(client, KEY);
    await waitFor(() => expect(field("new.rst")).toBeInTheDocument());
  });

  it("keeps the line under the field once a name is saved, so that no row moves under a click", async () => {
    const ROOT = operation("root.rst", { kind: "custom", name: null, missing_name: "no_segment" });
    await editPage({ [SPEC]: spec(ROOT, LIST), [EDIT]: spec({ ...ROOT, name: "get_root", missing_name: null }, LIST) });
    const lines = (path: string) => field(path).parentElement!.parentElement!.childElementCount;
    expect([lines("root.rst"), lines("list.rst")]).toEqual([2, 1]);

    type("root.rst", "get_root");
    enter("root.rst");

    await waitFor(() => expect(screen.queryByText("— nothing in the URI to name it by")).toBeNull());
    expect([lines("root.rst"), lines("list.rst")]).toEqual([2, 1]);
  });

  /** The page with a way off it that takes no focus from the field, as the browser's Back. */
  async function pageToLeave(answers: Record<string, unknown>) {
    const api = backend(answers);
    const Leave = () => {
      const navigate = useNavigate();
      return <button onClick={() => void navigate("/elsewhere")}>leave</button>;
    };
    const { client } = renderPage(
      <>
        <Leave />
        <Routes>
          <Route path="generation/:name/spec/:version/:resource" element={<GenerationSpecPage />} />
          <Route path="*" element={<p>another page</p>} />
        </Routes>
      </>,
      { path: "/generation/billing-api/spec/v1/7", route: "*" },
    );
    await screen.findByRole("heading", { name: "billing_api.invoices" });
    return { api, client, leave: () => fireEvent.click(screen.getByRole("button", { name: "leave" })) };
  }

  it("saves a typed name when the page is left with the focus still in the field", async () => {
    const { api, leave } = await pageToLeave({ [SPEC]: spec(LIST), [EDIT]: spec({ ...LIST, name: "search" }) });
    field("list.rst").focus();
    type("list.rst", "search");

    leave();

    expect(await screen.findByText("another page")).toBeInTheDocument();
    await waitFor(() => expect(api.sent(EDIT)).toEqual([{ path: "list.rst", name: "search" }]));
  });

  it("saves nothing over someone else's change when the page is left (ADR-0158)", async () => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST), [EDIT]: spec(LIST) };
    const { api, client, leave } = await pageToLeave(answers);
    type("list.rst", "search");
    answers[SPEC] = spec({ ...LIST, name: "theirs" });
    await pollAgain(client, KEY);
    await screen.findByText("Data changed");

    leave();

    expect(await screen.findByText("another page")).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.calls(EDIT)).toBe(0);
  });

  it("keeps the warning in a row until the click that saved its name is over, so that no row moves under it", async () => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST, EXPORT), [EDIT]: spec({ ...LIST, name: "search" }, EXPORT) };
    const { client } = await editPage(answers);
    type("list.rst", "search");
    answers[SPEC] = FAILED;
    await pollAgain(client, KEY);
    await screen.findByText(/Your unsaved name is kept/);

    fireEvent.pointerDown(kind("export.rst", "base"));
    fireEvent.blur(field("list.rst"));
    await waitFor(() => expect(field("list.rst")).not.toHaveAttribute("readonly"));
    expect(screen.getByText(/Your unsaved name is kept/)).toBeInTheDocument();
    fireEvent.pointerUp(kind("export.rst", "base"));

    await waitFor(() => expect(screen.queryByText(/Your unsaved name is kept/)).toBeNull());
  });

  it.each<[string, (on: HTMLElement) => void]>([
    ["the right button opens the menu", (on) => fireEvent.pointerDown(on, { button: 2 })],
    ["Ctrl opens the menu", (on) => fireEvent.pointerDown(on, { button: 0, ctrlKey: true })],
    [
      "a long touch opens the menu",
      (on) => {
        fireEvent.pointerDown(on, { button: 0 });
        fireEvent.contextMenu(on);
      },
    ],
    [
      "another window takes the focus",
      (on) => {
        fireEvent.pointerDown(on, { button: 0 });
        fireEvent.blur(window);
      },
    ],
  ])("still asks about someone else's change when %s and the press has no release", async (_what, press) => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST) };
    const { client } = await editPage(answers);
    press(field("list.rst"));
    type("list.rst", "search");
    answers[SPEC] = spec({ ...LIST, name: "theirs" });
    await pollAgain(client, KEY);

    expect(await screen.findByText("Data changed")).toBeInTheDocument();
    enter("list.rst");
    expect(screen.getByRole("button", { name: "Save my name" })).toHaveFocus();
  });

  it("asks about someone else's name that the answer to the user's own kind brings (ADR-0158)", async () => {
    const answer = later();
    const { api } = await editPage({ [SPEC]: spec(LIST), [EDIT]: answer.arrived });

    fireEvent.click(kind("list.rst", "custom"));
    type("list.rst", "search");
    answer.send(spec({ ...LIST, kind: "custom", name: "theirs" }));

    expect(await screen.findByText("Data changed")).toBeInTheDocument();
    fireEvent.blur(field("list.rst"));
    expect(field("list.rst")).toHaveValue("search");
    expect(api.sent(EDIT)).toEqual([{ path: "list.rst", kind: "custom" }]);
  });

  it("goes on asking when the typed name passes through someone else's, and takes theirs when it ends there", async () => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST) };
    const { client, api } = await editPage(answers);
    type("list.rst", "list_a");
    answers[SPEC] = spec({ ...LIST, name: "list_all", kind: "custom" });
    await pollAgain(client, KEY);

    type("list.rst", "list_all");
    type("list.rst", "list_all_servers");
    fireEvent.blur(field("list.rst"));
    expect(screen.getByText("Data changed")).toBeInTheDocument();
    expect(field("list.rst")).toHaveValue("list_all_servers");

    type("list.rst", "list_all");
    fireEvent.blur(field("list.rst"));
    expect(screen.queryByText("Data changed")).toBeNull();
    expect(kind("list.rst", "custom")).toHaveAttribute("aria-pressed", "true");
    expect(api.calls(EDIT)).toBe(0);
  });

  it.each([
    ["gone", NOT_FOUND, NOT_FOUND, "Page not found.", "That is no longer there on the service"],
    [
      "not confirmed",
      CONFLICT,
      { name: "invoices", confirmed: false, operations: null, classes: null },
      "Resource not confirmed",
      "That could not be done right now",
    ],
  ])("still says a name was refused when the resource is %s and the page with it", async (_what, refusal, after, page, title) => {
    const answers: Record<string, unknown> = { [SPEC]: spec(LIST), [EDIT]: refusal };
    await editPage(answers);
    answers[SPEC] = after;

    type("list.rst", "search");
    enter("list.rst");

    expect(await screen.findByText(page)).toBeInTheDocument();
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.getByText(/^billing-api · list\.rst \(search\)/)).toBeInTheDocument();
  });

  it("says a name was refused after the page was left, until it is dismissed", async () => {
    const answer = later();
    await editPage({ [SPEC]: spec(LIST), [EDIT]: answer.arrived });

    type("list.rst", "class");
    fireEvent.blur(field("list.rst"));
    fireEvent.click(screen.getByRole("link", { name: "billing-api layout" }));
    expect(await screen.findByText("another page")).toBeInTheDocument();
    answer.send(INVALID());

    expect(await screen.findByText("Method name not saved")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByText("Method name not saved")).toBeNull());
    expect(screen.getByText("another page")).toBeInTheDocument();
  });

  it("sends a save that waits for another one while the tab is hidden", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get");
    const flip = (state: DocumentVisibilityState) => {
      visibility.mockReturnValue(state);
      fireEvent(document, new Event("visibilitychange", { bubbles: true }));
    };
    try {
      const first = later();
      const { api } = await editPage({ [SPEC]: spec(LIST, EXPORT), [EDIT]: first.arrived }, createQueryClient());
      type("list.rst", "search");
      fireEvent.blur(field("list.rst"));
      type("export.rst", "dump");
      flip("hidden");
      fireEvent.blur(field("export.rst"));
      await waitFor(() => expect(api.calls(EDIT)).toBe(1));

      first.send(spec({ ...LIST, name: "search" }, EXPORT));

      await waitFor(() => expect(api.calls(EDIT)).toBe(2));
    } finally {
      flip("visible");
      visibility.mockRestore();
    }
  });

  it("saves a name at once when the focus went with the tab, which counts as offline while hidden", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get");
    try {
      const { api } = await editPage({ [SPEC]: spec(LIST), [EDIT]: spec({ ...LIST, name: "search" }) }, createQueryClient());
      type("list.rst", "search");

      visibility.mockReturnValue("hidden");
      fireEvent(document, new Event("visibilitychange"));
      fireEvent.blur(field("list.rst"));

      await waitFor(() => expect(api.calls(EDIT)).toBe(1));
    } finally {
      visibility.mockRestore();
      fireEvent(document, new Event("visibilitychange"));
    }
  });

  describe("resetting it (ISS-0113)", () => {
    const RESET = `${EDIT}/reset`;
    const EDITED = operation("list.rst", { kind: "custom", name: "search", edited: true });
    const resetOf = (path: string) => within(row(path)).queryByRole("button", { name: /^Reset the kind and the SDK method name/ });

    it("offers it only for an operation with a manual edit, and brings the defaults back in one request (ADR-0125)", async () => {
      const { api } = await editPage({ [SPEC]: spec(EDITED, EXPORT), [RESET]: spec(LIST, EXPORT) });
      expect(resetOf("export.rst")).toBeNull();
      expect(resetOf("list.rst")).toHaveTextContent("Reset");

      fireEvent.click(resetOf("list.rst")!);

      await waitFor(() => expect(resetOf("list.rst")).toBeNull());
      expect(field("list.rst")).toHaveValue("list");
      expect(kind("list.rst", "base")).toHaveAttribute("aria-pressed", "true");
      expect(field("list.rst")).toHaveFocus();
      expect(api.sent(RESET)).toEqual([{ path: "list.rst" }]);
      expect(api.calls(EDIT)).toBe(0);
      expect(api.calls(SPEC)).toBe(1);
    });

    it("comes with the first edit of an operation", async () => {
      await editPage({ [SPEC]: spec(LIST), [EDIT]: spec(EDITED) });

      fireEvent.click(kind("list.rst", "custom"));

      await waitFor(() => expect(resetOf("list.rst")).not.toBeNull());
    });

    it("is not there for a viewer (ADR-0133)", async () => {
      session.token = tokenWithRoles("viewer");
      await editPage({ [SPEC]: spec(EDITED) });

      expect(within(row("list.rst")).queryByRole("button")).toBeNull();
    });

    it("drops a name typed next to it, unsent: a press leaves the focus in the field", async () => {
      const { api } = await editPage({ [SPEC]: spec(EDITED), [RESET]: spec(LIST) });
      type("list.rst", "class");

      expect(fireEvent.mouseDown(resetOf("list.rst")!)).toBe(false);
      fireEvent.click(resetOf("list.rst")!);
      fireEvent.blur(field("list.rst"));

      await waitFor(() => expect(field("list.rst")).toHaveValue("list"));
      expect(api.sent(RESET)).toHaveLength(1);
      expect(api.calls(EDIT)).toBe(0);
    });

    it("is sent once, with the row locked until the answer", async () => {
      const answer = later();
      const { api } = await editPage({ [SPEC]: spec(EDITED), [RESET]: answer.arrived });

      fireEvent.click(resetOf("list.rst")!);
      fireEvent.click(resetOf("list.rst")!);
      fireEvent.click(kind("list.rst", "base"));

      expect(field("list.rst")).toHaveAttribute("readonly");
      expect(resetOf("list.rst")).toHaveAttribute("aria-disabled", "true");
      answer.send(spec(LIST));
      await waitFor(() => expect(field("list.rst")).not.toHaveAttribute("readonly"));
      expect(api.calls(RESET)).toBe(1);
      expect(api.calls(EDIT)).toBe(0);
    });

    it.each([
      [
        "name",
        () => {
          type("list.rst", "find");
          enter("list.rst");
        },
        { name: "find" },
      ],
      ["kind", () => fireEvent.click(kind("list.rst", "base")), { kind: "list" }],
    ])("waits for a %s on its way, and undoes it too", async (_what, edit, saved) => {
      const answer = later();
      const { api } = await editPage({ [SPEC]: spec(EDITED), [EDIT]: answer.arrived, [RESET]: spec(LIST) });
      edit();
      await waitFor(() => expect(api.calls(EDIT)).toBe(1));

      fireEvent.click(resetOf("list.rst")!);
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(api.calls(RESET)).toBe(0);
      answer.send(spec({ ...EDITED, ...saved }));

      await waitFor(() => expect(resetOf("list.rst")).toBeNull());
      expect(api.calls(RESET)).toBe(1);
      expect(field("list.rst")).toHaveValue("list");
      expect(kind("list.rst", "base")).toHaveAttribute("aria-disabled", "false");
      expect(screen.queryByText("Data changed")).toBeNull();
    });

    it("ends the message about a name refused while the reset waits for its answer, not one of another operation", async () => {
      const refusal = later();
      let edits = 0;
      const { api } = await editPage({
        [SPEC]: spec(EDITED, EXPORT),
        [EDIT]: () => (edits++ === 0 ? INVALID() : refusal.arrived),
        [RESET]: spec(LIST, EXPORT),
      });
      type("export.rst", "import");
      enter("export.rst");
      expect(await screen.findByText(/“import” is not allowed/)).toBeInTheDocument();
      type("list.rst", "class");
      enter("list.rst");
      await waitFor(() => expect(api.calls(EDIT)).toBe(2));

      fireEvent.click(resetOf("list.rst")!);
      refusal.send(INVALID());

      await waitFor(() => expect(resetOf("list.rst")).toBeNull());
      expect(screen.queryByText(/“class” is not allowed/)).toBeNull();
      expect(screen.getByText(/“import” is not allowed/)).toBeInTheDocument();
    });

    it("keeps the edit and says so when it fails, until it is sent again", async () => {
      const answers: Record<string, unknown> = { [SPEC]: spec(EDITED), [RESET]: FAILED };
      await editPage(answers);

      fireEvent.click(resetOf("list.rst")!);

      expect(await screen.findByText("That did not go through")).toBeInTheDocument();
      expect(screen.getByText(/^billing-api · list\.rst \(Reset\):/)).toBeInTheDocument();
      expect(field("list.rst")).toHaveValue("search");
      expect(field("list.rst")).not.toHaveAttribute("readonly");
      answers[RESET] = spec(LIST);
      fireEvent.click(resetOf("list.rst")!);

      await waitFor(() => expect(resetOf("list.rst")).toBeNull());
      expect(screen.queryByText("That did not go through")).toBeNull();
    });

    it("ends the message about a name refused before", async () => {
      await editPage({ [SPEC]: spec(EDITED), [EDIT]: INVALID, [RESET]: spec(LIST) });
      type("list.rst", "class");
      enter("list.rst");
      expect(await screen.findByText("Method name not saved")).toBeInTheDocument();

      fireEvent.click(resetOf("list.rst")!);

      await waitFor(() => expect(resetOf("list.rst")).toBeNull());
      expect(screen.queryByText("Method name not saved")).toBeNull();
    });

    it("leaves a name typed in another row, which is saved as its field is left", async () => {
      const { api } = await editPage({
        [SPEC]: spec(EDITED, EXPORT),
        [RESET]: spec(LIST, EXPORT),
        [EDIT]: spec(LIST, { ...EXPORT, name: "dump", edited: true }),
      });
      field("export.rst").focus();
      type("export.rst", "dump");

      fireEvent.click(resetOf("list.rst")!);

      await waitFor(() => expect(resetOf("export.rst")).not.toBeNull());
      expect(api.sent(EDIT)).toEqual([{ path: "export.rst", name: "dump" }]);
      expect(field("list.rst")).toHaveValue("list");
      expect(field("export.rst")).toHaveValue("dump");
    });

    it("waits for the answer about someone else's change, and asks when they reset the operation meanwhile", async () => {
      const answers: Record<string, unknown> = { [SPEC]: spec(EDITED), [RESET]: spec(LIST) };
      const { client, api } = await editPage(answers);
      type("list.rst", "mine");
      answers[SPEC] = spec(LIST);
      await pollAgain(client, KEY);

      expect(await screen.findByText("Data changed")).toBeInTheDocument();
      fireEvent.click(resetOf("list.rst")!);
      expect(api.calls(RESET)).toBe(0);
      expect(field("list.rst")).toHaveValue("mine");
    });
  });
});
