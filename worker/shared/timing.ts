export interface TimingEntry {
	name: string;
	dur?: number;
	desc?: string;
}

export class RequestTiming {
	private readonly entries: TimingEntry[] = [];
	private readonly startedAt = Date.now();

	add(name: string, durMs?: number, desc?: string): void {
		this.entries.push({
			name,
			...(durMs !== undefined ? { dur: Math.max(0, Math.round(durMs)) } : {}),
			...(desc ? { desc } : {}),
		});
	}

	async measure<T>(name: string, fn: () => Promise<T>, desc?: string): Promise<T> {
		const start = Date.now();
		try {
			return await fn();
		} finally {
			this.add(name, Date.now() - start, desc);
		}
	}

	toHeader(): string {
		const entries = [
			...this.entries,
			{ name: "worker", dur: Math.max(0, Date.now() - this.startedAt) },
		];
		return entries
			.map((entry) => {
				const parts = [entry.name];
				if (entry.dur !== undefined) parts.push(`dur=${entry.dur}`);
				if (entry.desc) parts.push(`desc="${entry.desc.replaceAll('"', "")}"`);
				return parts.join(";");
			})
			.join(", ");
	}

	toCompactJson(): string | null {
		if (this.entries.length === 0) return null;
		const stages: Record<string, number> = {};
		for (const entry of this.entries) {
			if (entry.dur === undefined || !Number.isFinite(entry.dur)) continue;
			stages[entry.name] = (stages[entry.name] ?? 0) + entry.dur;
		}
		return Object.keys(stages).length > 0 ? JSON.stringify(stages) : null;
	}
}
