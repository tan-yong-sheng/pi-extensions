export type OverlayTextMetrics = {
	visibleWidth: (value: string) => number;
	truncate: (value: string, width: number, ellipsis: string) => string;
};

/** Keep the summary single-line while reserving space for dependency context. */
export function fitTaskSummary(
	command: string,
	dependencies: number[] | undefined,
	availableWidth: number,
	metrics: OverlayTextMetrics,
): string {
	if (availableWidth <= 0) return "";
	let relation = "";
	if (dependencies?.length) {
		const ids = dependencies.map((id) => `#${id}`).join(",");
		relation = ` · after ${ids}`;
		if (dependencies.length > 2 || metrics.visibleWidth(relation) > availableWidth) {
			relation = ` · after #${dependencies[0]}${dependencies.length > 1 ? ` +${dependencies.length - 1}` : ""}`;
		}
		if (metrics.visibleWidth(relation) > availableWidth) {
			relation = metrics.truncate(relation, availableWidth, "…");
		}
	}
	const commandWidth = Math.max(0, availableWidth - metrics.visibleWidth(relation));
	const visibleCommand = metrics.visibleWidth(command) > commandWidth
		? metrics.truncate(command, commandWidth, "…")
		: command;
	return `${visibleCommand}${relation}`;
}

/** Clip/pad row content while keeping a fixed blank inset before the border. */
export function padOverlayRow(
	value: string,
	innerWidth: number,
	rightPadding: number,
	metrics: OverlayTextMetrics,
): string {
	const contentWidth = Math.max(0, innerWidth - rightPadding);
	const clipped = metrics.visibleWidth(value) > contentWidth
		? metrics.truncate(value, contentWidth, "")
		: value;
	return clipped + " ".repeat(Math.max(0, contentWidth - metrics.visibleWidth(clipped)) + rightPadding);
}
