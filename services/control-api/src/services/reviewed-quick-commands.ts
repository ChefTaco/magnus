/**
 * The reviewed quick commands: the finite read-only diagnostics of the command completion
 * registry, matched exactly (command, arguments, timeout, no working directory, no environment).
 * The quick-command route runs nothing else, and a service credential that may dispatch commands
 * is held to the same list.
 */
import { optional } from '../utils/optional.js';
import {
  COMMAND_COMPLETION_REGISTRY,
  commandCompletionRequestDescriptor,
  type CommandCompletionDescriptor,
} from '../security/command-completion-registry.js';

export interface QuickCommandRequest {
  command: string;
  args: readonly string[];
  timeoutSeconds: number;
  workingDirectory?: string | undefined;
  environment?: Record<string, string> | undefined;
}

export interface ReviewedQuickCommand {
  /** The command as the registry spells it. */
  command: string;
  descriptor: CommandCompletionDescriptor;
}

const STATUS_ARGS = JSON.stringify(['status', 'magnus-agent', '--no-pager']);

/** The registry entry a request names, or undefined when it is not a reviewed quick command. */
export function reviewedQuickCommand(request: QuickCommandRequest): ReviewedQuickCommand | undefined {
  const args = [...request.args];
  // Only the fixed agent status check has a relative spelling. No shell string, changed
  // argument list, working directory or timeout acquires this diagnostic scope.
  const command = request.command === 'systemctl' && request.timeoutSeconds === 15 && request.workingDirectory === undefined
    && JSON.stringify(args) === STATUS_ARGS ? '/usr/bin/systemctl' : request.command;
  const descriptor = commandCompletionRequestDescriptor({ command, args, timeoutSeconds: request.timeoutSeconds,
    ...optional('workingDirectory', request.workingDirectory), ...optional('environment', request.environment) });
  return descriptor ? { command, descriptor } : undefined;
}

/** The reviewed quick commands in words, for an error message. */
export function describeReviewedQuickCommands(): string {
  return COMMAND_COMPLETION_REGISTRY.descriptors
    .map(descriptor => `"${[descriptor.command, ...descriptor.args].join(' ')}" with timeoutSeconds ${descriptor.timeoutSeconds}`)
    .join('; ');
}
