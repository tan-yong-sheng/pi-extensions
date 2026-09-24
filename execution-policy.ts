export type ExecutionOwner = "foreground" | "background";

export type ExecutionConflict = {
	owner: ExecutionOwner;
	command: string;
	taskId?: number;
};

export type BackgroundExecution = {
	id: number;
	command: string;
};

/**
 * Equality for shell commands is deliberately conservative.
 * We normalize line endings and surrounding whitespace, but do not parse or
 * rewrite shell syntax where two strings that look similar may behave
 * differently.
 */
export function normalizeExecutionCommand(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const command = value.replace(/\r\n?/g, "\n").trim();
	return command || undefined;
}

export class ExecutionPolicy {
	private readonly foreground = new Map<string, { callId: string; command: string }>();
	private readonly background = new Map<number, BackgroundExecution>();

	beginForeground(callId: string, command: unknown): void {
		const normalized = normalizeExecutionCommand(command);
		if (normalized) this.foreground.set(callId, { callId, command: normalized });
	}

	endForeground(callId: string): void {
		this.foreground.delete(callId);
	}

	findForeground(command: unknown): ExecutionConflict | undefined {
		const normalized = normalizeExecutionCommand(command);
		if (!normalized) return undefined;
		for (const execution of this.foreground.values()) {
			if (execution.command === normalized) return { owner: "foreground", command: normalized };
		}
		return undefined;
	}

	syncBackground(tasks: readonly BackgroundExecution[]): void {
		this.background.clear();
		for (const task of tasks) {
			const command = normalizeExecutionCommand(task.command);
			if (command) this.background.set(task.id, { id: task.id, command });
		}
	}

	rememberBackground(id: number, command: unknown): void {
		const normalized = normalizeExecutionCommand(command);
		if (normalized) this.background.set(id, { id, command: normalized });
	}

	forgetBackground(id: number): void {
		this.background.delete(id);
	}

	findBackground(command: unknown): ExecutionConflict | undefined {
		const normalized = normalizeExecutionCommand(command);
		if (!normalized) return undefined;
		for (const execution of this.background.values()) {
			if (execution.command === normalized) {
				return { owner: "background", command: normalized, taskId: execution.id };
			}
		}
		return undefined;
	}

	clear(): void {
		this.foreground.clear();
		this.background.clear();
	}
}
