// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter, useLocation } from "@/lib/router";

const closeNewAgent = vi.hoisted(() => vi.fn());
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/hooks/useAwsAgentcoreEnabled", () => ({ useAwsAgentcoreEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useAzureFoundryEnabled", () => ({ useAzureFoundryEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useHarnessPolicy", () => ({ useHarnessPolicy: () => ({ isCloudRunnerProviderAllowed: () => true }) }));
vi.mock("@/api/agents", () => ({ agentsApi: { get: vi.fn().mockResolvedValue({
  id: "draft", companyId: "company-1", name: "Draft", pauseReason: "setup", metadata: { setupAdapterPending: true }, adapterType: "", adapterConfig: {},
}) } }));
vi.mock("@/components/new-agent/AgentBasicsDialog", () => ({
  isCoreProviderAdapter: () => false,
  AgentBasicsDialog: ({ open, onInvite }: { open: boolean; onInvite?: () => void }) => {
    const [name, setName] = useState("");
    if (!open) return null;
    return <div>basics {name}<button onClick={() => setName("Nova")}>Name</button>{onInvite && <button onClick={onInvite}>Invite</button>}</div>;
  },
}));
vi.mock("@/components/new-agent/ExternalAgentInviteDialog", () => ({
  ExternalAgentInviteDialog: ({ companyId, initialPreset, onBack, onClose }: { companyId: string; initialPreset?: string; onBack: () => void; onClose: () => void }) =>
    <div>invite {companyId} {initialPreset ?? "picker"}<button onClick={onBack}>Back</button><button onClick={onClose}>Close</button></div>,
}));

vi.mock("@/context/DialogContext", () => ({ useDialog: () => ({ newAgentOpen: true, closeNewAgent }) }));

import { NewAgentDialog } from "@/components/NewAgentDialog";
import { NewAgent } from "./NewAgent";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function Path() {
  return <output>{useLocation().pathname}</output>;
}

async function render(path: string, view = <NewAgent />) {
  await act(async () => root.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>{view}<Path /></MemoryRouter>
    </QueryClientProvider>,
  ));
}
async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find(item => item.textContent === label);
  await act(async () => button!.click());
}

it("opens the external agent invitation and keeps the typed name on return", async () => {
  await render("/agents/new");
  await click("Name");
  await click("Invite");
  expect(container.textContent).toContain("invite company-1 picker");
  expect(container.textContent).not.toContain("basics");
  await click("Back");
  expect(container.textContent).toContain("basics Nova");
  expect(container.textContent).not.toContain("invite company-1");
});

it("goes to the agent list when the invitation closes", async () => {
  await render("/agents/new");
  await click("Invite");
  await click("Close");
  expect(container.querySelector("output")?.textContent).toMatch(/\/agents\/all$/);
});

it("does not offer an invitation while an agent draft is being set up", async () => {
  await render("/agents/new?setupAgentId=draft");
  await vi.waitFor(() => expect(container.textContent).toContain("basics"));
  expect([...container.querySelectorAll("button")].map(item => item.textContent)).not.toContain("Invite");
});

it("keeps the typed name in the new agent dialog and closes the dialog from the invitation", async () => {
  await render("/dashboard", <NewAgentDialog />);
  await click("Name");
  await click("Invite");
  await click("Back");
  expect(container.textContent).toContain("basics Nova");
  await click("Invite");
  await click("Close");
  expect(closeNewAgent).toHaveBeenCalledOnce();
});
