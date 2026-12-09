import { list, object, text } from './protocol.ts';
import type { Data } from './protocol.ts';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export type Effort = typeof EFFORTS[number];
export type AgentModels = { id: string; efforts: string[] }[];

export function normalizeModel(model?: string, effort?: Effort): { model?: string; effort?: Effort } {
  const suffix = EFFORTS.find(value => model?.endsWith(`-${value}`));
  if (!suffix) return { model, effort };
  if (effort && effort !== suffix) throw new Error('Model effort suffix conflicts with effort');
  return { model: model!.slice(0, -suffix.length - 1), effort: suffix };
}

export function configOption(details: Data, id: string): Data | undefined {
  return list(details.configOptions).map(object).find(option => option.id === id);
}

export function configValues(details: Data, id: string): string[] {
  return [...new Set(list(configOption(details, id)?.options).flatMap(value => {
    const choice = object(value);
    return Array.isArray(choice.options) ? choice.options.map(row => text(object(row).value)) : [text(choice.value)];
  }).filter((value): value is string => !!value))];
}

export function advertisedModels(details: Data): AgentModels | undefined {
  const ids = configValues(details, 'model');
  const efforts = configValues(details, 'thought_level');
  return ids.length ? ids.map(id => ({ id, efforts })) : undefined;
}

export function checkConfig(details: Data, id: string, value: string): void {
  const values = configValues(details, id);
  if (!values.includes(value)) throw new Error(`Unsupported ACP ${id} ${JSON.stringify(value)}; available values: ${values.join(', ') || '(none)'}`);
}
