import { object, permissionOption, rejectPermission, selected, text } from './protocol.ts';
import type { Data, PermissionReply } from './protocol.ts';

export interface ApprovalPolicy {
  readOnly?: boolean;
  exposeTools: readonly string[];
  allowOtherMcp?: readonly { server: string; tools?: readonly string[] }[];
  agentToolKinds?: { allow?: readonly string[]; deny?: readonly string[] };
}
export interface ApprovalDecision {
  decision: 'allow' | 'reject';
  reason: string;
  reply: PermissionReply;
}
const allowedKinds = ['read', 'search', 'think', 'fetch', 'edit', 'move', 'delete', 'execute'];
const deniedKinds = ['switch_mode', 'other'];
const knownKinds = new Set([...allowedKinds, ...deniedKinds]);

export function assertWritable(policy: ApprovalPolicy): void {
  if (policy.readOnly) throw new Error('Read-only ACP runs are not supported: workspace edits may bypass approval');
}

export function approve(params: Data, policy: ApprovalPolicy, bridgeServer?: string): ApprovalDecision {
  const reject = (reason: string): ApprovalDecision => ({ decision: 'reject', reason, reply: rejectPermission(params) });
  const allow = (reason: string): ApprovalDecision => {
    const option = permissionOption(params, 'allow_once');
    return option === undefined ? reject('No one-time allow option') : { decision: 'allow', reason, reply: selected(option) };
  };
  if (policy.readOnly) return reject('Read-only ACP runs are not supported');
  const tool = object(params.toolCall);
  const input = object(tool.rawInput);
  if ('ServerName' in input || 'ToolName' in input || 'Arguments' in input) {
    const server = text(input.ServerName);
    const name = text(input.ToolName);
    if (!server || !name) return reject('Unrecognized MCP tool');
    if (server === bridgeServer) return policy.exposeTools.includes(name) ? allow('Exposed bridge tool') : reject('Bridge tool not exposed');
    return policy.allowOtherMcp?.some(rule => rule.server === server && (!rule.tools || rule.tools.includes(name)))
      ? allow('MCP tool allowed by policy') : reject('Other MCP tool not allowed');
  }
  const kind = text(tool.kind);
  if (!kind || !knownKinds.has(kind)) return reject('Unrecognized agent tool kind');
  const deny = policy.agentToolKinds?.deny ?? deniedKinds;
  const permit = policy.agentToolKinds?.allow ?? allowedKinds;
  return !deny.includes(kind) && permit.includes(kind) ? allow('Agent tool kind allowed by policy') : reject('Agent tool kind not allowed');
}
