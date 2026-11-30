import { alert } from './discord';
import { probe, type ProbeResult } from './probe';
import { readChecks, writeChecks, type ChecksState, type CheckState } from './store';
import type { Check } from './watch-list';

/** How many runs in a row a check must fail before it is announced down. */
const DOWN_AFTER_RUNS = 3;

/**
 * Runs every check, and alerts tech-team-alerts when one goes down or comes back. State is written
 * only when a check changes or its count of failed runs does, so a quiet run costs no KV writes and
 * a check that stays down alerts once.
 */
export async function runChecks(env: Env, now: Date, list: Check[]): Promise<void> {
	const before = await readChecks(env);
	const results = await Promise.all(
		list.map(async (check) => ({ check, ...(await probe(check)) }))
	);

	const after: ChecksState = {};
	const alerts: string[] = [];
	for (const { check, ...result } of results) {
		const previous = before[check.name];
		const state = nextState(previous, result, now.toISOString());
		after[check.name] = state;
		if (!state.up && previous?.up !== false) {
			alerts.push(`🔴 **${check.name}** is down: ${state.detail} (${target(check)})`);
		} else if (state.up && previous?.up === false) {
			alerts.push(`🟢 **${check.name}** is back up after ${duration(previous.since, now)}.`);
		}
	}

	if (changed(before, after)) await writeChecks(env, after);
	for (const message of alerts) await alert(env, message);
}

/** A check's state after a run. Returns `previous` itself when the run changes nothing. */
function nextState(
	previous: CheckState | undefined,
	{ up, detail }: ProbeResult,
	now: string
): CheckState {
	if (up) {
		if (previous?.up && !previous.failures) return previous;
		// A streak that was never announced leaves the check up since before it.
		return { up, since: previous?.up ? previous.since : now, detail };
	}
	if (previous?.up === false) return previous;

	const failures = (previous?.failures ?? 0) + 1;
	const failingSince = previous?.failingSince ?? now;
	if (failures >= DOWN_AFTER_RUNS) return { up: false, since: failingSince, detail };
	return { up: true, since: previous?.since ?? now, detail, failures, failingSince };
}

function target(check: Check): string {
	return 'url' in check ? check.url : `${check.host}:${check.port}`;
}

/** Compares by reference: nextState returns the same object for a check that didn't change. */
function changed(before: ChecksState, after: ChecksState): boolean {
	const names = new Set([...Object.keys(before), ...Object.keys(after)]);
	for (const name of names) {
		if (before[name] !== after[name]) return true;
	}
	return false;
}

/** "20 min", "3 h 5 min" or "2 d 4 h". */
export function duration(since: string, now: Date): string {
	const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(since)) / 60_000));
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} h ${minutes % 60} min`;
	return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}
