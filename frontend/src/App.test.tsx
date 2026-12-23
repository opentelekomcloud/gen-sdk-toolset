import { afterEach, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import App from "./App";
import { keys } from "./features/scan/api/queries";
import { ApiError } from "./features/scan/api/client";
import { renderPage, stubEmptyApi } from "./test/render";
import { tokenWithRoles } from "./test/token";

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

afterEach(() => vi.unstubAllGlobals());

it("shows an edit of an operation that failed on any page, not only where it was made (ISS-0145)", async () => {
  session.token = tokenWithRoles("worker");
  stubEmptyApi();
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const failing = client.getMutationCache().build(client, {
    mutationKey: keys.genSpecEdit("billing-api", "v1", 7),
    mutationFn: () => Promise.reject(new ApiError(500, "internal_error", "down")),
  });
  await failing
    .execute({ service: "billing-api", title: "list.rst", edit: { path: "list.rst", name: "search" } } as never)
    .catch(() => {});

  renderPage(<App />, { path: "/nowhere", route: "*", client });

  expect(await screen.findByText("Page not found.")).toBeInTheDocument();
  expect(screen.getByText("billing-api · list.rst (search): down")).toBeInTheDocument();
});
