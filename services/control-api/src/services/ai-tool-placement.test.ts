import { describe, expect, it, vi } from 'vitest';

vi.mock('../db/index.js', () => ({ getDb: () => ({}) }));

const { listAvailableTools } = await import('./ai-tools.js');
const { DANGEROUS_TOOLS, DEFAULT_TOOL_APPROVAL_POLICY, resolveToolApprovalPolicy, toolCallBlock } = await import('./ai-assistant-service.js');

describe('where the assistant\'s tools stand by default', () => {
  const placed = [...DEFAULT_TOOL_APPROVAL_POLICY.alwaysAllow, ...DEFAULT_TOOL_APPROVAL_POLICY.requireApproval, ...DEFAULT_TOOL_APPROVAL_POLICY.alwaysDeny];

  it('places every registered tool on exactly one list, and lists nothing that is not registered', () => {
    const registered = listAvailableTools();
    expect(registered.length).toBeGreaterThan(40);
    expect([...placed].sort()).toEqual([...registered].sort());
    expect(new Set(placed).size).toBe(placed.length);
  });

  it('lets each registered tool run or wait for approval, and nothing else', () => {
    const gate = { policy: resolveToolApprovalPolicy(null), disabled: new Set<string>() };
    const waits = listAvailableTools().filter((name) => toolCallBlock(name, gate) === 'approval').sort();
    expect(waits).toEqual(['createSkillDraft', 'execCommand', 'forgetMemory', 'generateRunbook', 'runSkill', 'storeMemory', 'writeFile']);
    expect(listAvailableTools().filter((name) => toolCallBlock(name, gate) === 'denied')).toEqual([]);
    for (const name of DANGEROUS_TOOLS) expect(toolCallBlock(name, gate)).toBe('approval');
    expect(toolCallBlock('toolNobodyPlaced', gate)).toBe('denied');
  });
});
