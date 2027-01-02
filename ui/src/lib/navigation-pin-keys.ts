import { formatAgentChatPinKey } from "@paperclipai/shared";

export const taskPinKey = (companyId: string, id: string) => `task:${companyId}:${id}`;
export const agentChatPinKey = formatAgentChatPinKey;
export const projectPinKey = (project: { companyId: string; id: string }) => `project:${project.companyId}:${project.id}`;
