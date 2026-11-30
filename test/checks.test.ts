import { reset } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closedPorts, fakeNet, type FakeNet } from './helpers/fakes';

vi.mock('cloudflare:sockets', async () => (await import('./helpers/fakes')).fakeSockets());

import { runChecks } from '../src/checks';
import { readChecks, writeChecks } from '../src/store';
import type { Check } from '../src/watch-list';

const SITE_A = 'https://a.example.com/';
const SITE_B = 'https://b.example.com/healthz';

const LIST: Check[] = [
	{ name: 'Site A', url: SITE_A },
	{ name: 'Site B', url: SITE_B },
	{ name: 'Voice', host: 'voice.example.com', port: 30033 }
];

const T0 = new Date('2026-10-25T12:00:00Z');
const minutesAfter = (m: number) => new Date(T0.getTime() + m * 60_000);

/** Three runs, 5, 10 and 15 minutes in: enough to announce a check that fails all of them. */
async function failThreeRuns() {
	for (const minutes of [5, 10, 15]) await runChecks(env, minutesAfter(minutes), LIST);
}

let net: FakeNet;

beforeEach(async () => {
	await reset();
	closedPorts.clear();
	net = fakeNet();
	// Timers fire as soon as they are the next thing to wait for, so a retry's wait takes no time.
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	vi.setTimerTickMode('nextTimerAsync');
	vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('the scheduled checks', () => {
	it('records every check as up on the first run, without alerting', async () => {
		await runChecks(env, T0, LIST);

		expect(net.alerts).toEqual([]);
		const state = await readChecks(env);
		expect(Object.keys(state).sort()).toEqual(['Site A', 'Site B', 'Voice']);
		for (const check of Object.values(state)) {
			expect(check).toMatchObject({ up: true, since: T0.toISOString() });
		}
	});

	it('checks each site over HTTPS at its URL', async () => {
		await runChecks(env, T0, LIST);

		expect(net.fetched.sort()).toEqual([SITE_A, SITE_B]);
	});

	it.each([1, 2])(
		'stays up, without alerting, when %i failed runs end in a good one',
		async (n) => {
			await runChecks(env, T0, LIST);
			net.site(SITE_A, 502);
			for (let run = 1; run <= n; run++) {
				await runChecks(env, minutesAfter(5 * run), LIST);
				expect((await readChecks(env))['Site A']).toMatchObject({
					up: true,
					since: T0.toISOString()
				});
			}
			net.site(SITE_A, 200);

			await runChecks(env, minutesAfter(5 * (n + 1)), LIST);

			expect(net.alerts).toEqual([]);
			expect((await readChecks(env))['Site A']).toEqual({
				up: true,
				since: T0.toISOString(),
				detail: 'HTTP 200'
			});
		}
	);

	it('starts counting again after a good run', async () => {
		await runChecks(env, T0, LIST);
		net.site(SITE_A, 502);
		await runChecks(env, minutesAfter(5), LIST);
		await runChecks(env, minutesAfter(10), LIST);
		net.site(SITE_A, 200);
		await runChecks(env, minutesAfter(15), LIST);
		net.site(SITE_A, 502);

		await runChecks(env, minutesAfter(20), LIST);
		await runChecks(env, minutesAfter(25), LIST);
		expect(net.alerts).toEqual([]);

		await runChecks(env, minutesAfter(30), LIST);
		expect(net.alerts).toHaveLength(1);
		expect((await readChecks(env))['Site A']?.since).toBe(minutesAfter(20).toISOString());
	});

	it('alerts once on the third failed run in a row, down since the first', async () => {
		await runChecks(env, T0, LIST);
		net.site(SITE_A, 500);
		await runChecks(env, minutesAfter(5), LIST);
		await runChecks(env, minutesAfter(10), LIST);
		expect(net.alerts).toEqual([]);
		net.site(SITE_A, 502);

		await runChecks(env, minutesAfter(15), LIST);

		expect(net.alerts).toEqual([`🔴 **Site A** is down: HTTP 502 (${SITE_A})`]);
		expect((await readChecks(env))['Site A']).toEqual({
			up: false,
			since: minutesAfter(5).toISOString(),
			detail: 'HTTP 502'
		});
	});

	it('does not alert again, or write, while a site stays down', async () => {
		await runChecks(env, T0, LIST);
		net.site(SITE_A, 503);
		await failThreeRuns();
		const put = vi.spyOn(env.STATUS, 'put');

		await runChecks(env, minutesAfter(20), LIST);
		await runChecks(env, minutesAfter(25), LIST);

		expect(net.alerts).toHaveLength(1);
		expect(put).not.toHaveBeenCalled();
		expect((await readChecks(env))['Site A']?.since).toBe(minutesAfter(5).toISOString());
	});

	it('does not write at all while nothing changes', async () => {
		await runChecks(env, T0, LIST);
		const put = vi.spyOn(env.STATUS, 'put');

		await runChecks(env, minutesAfter(5), LIST);

		expect(put).not.toHaveBeenCalled();
	});

	it('alerts when a site comes back, saying how long it was down', async () => {
		await runChecks(env, T0, LIST);
		net.site(SITE_A, 500);
		await failThreeRuns();
		net.site(SITE_A, 200);

		await runChecks(env, minutesAfter(25), LIST);

		expect(net.alerts).toHaveLength(2);
		expect(net.alerts[1]).toContain('Site A');
		expect(net.alerts[1]).toMatch(/back up/i);
		expect(net.alerts[1]).toContain('20 min');
		expect((await readChecks(env))['Site A']).toMatchObject({
			up: true,
			since: minutesAfter(25).toISOString()
		});
	});

	it('treats a site it cannot reach as down', async () => {
		await runChecks(env, T0, LIST);
		net.site(SITE_B, 'unreachable');

		await failThreeRuns();

		expect(net.alerts).toHaveLength(1);
		expect(net.alerts[0]).toContain('Site B');
		expect((await readChecks(env))['Site B']?.up).toBe(false);
	});

	it('counts a redirect as up, since the site is answering', async () => {
		net.site(SITE_A, 200);
		net.site(SITE_B, 302);

		await runChecks(env, T0, LIST);

		const state = await readChecks(env);
		expect(state['Site A']?.up).toBe(true);
		expect(state['Site B']?.up).toBe(true);
		expect(net.alerts).toEqual([]);
	});

	it('counts a 404 as down, as Traefik answers for a stopped container', async () => {
		await runChecks(env, T0, LIST);
		net.site(SITE_A, 404);

		await failThreeRuns();

		expect((await readChecks(env))['Site A']?.up).toBe(false);
		expect(net.alerts).toHaveLength(1);
		expect(net.alerts[0]).toContain('Site A');
	});

	it('counts a run as failed only when the retry fails too', async () => {
		await runChecks(env, T0, LIST);
		net.site(SITE_A, 502);
		await runChecks(env, minutesAfter(5), LIST);
		await runChecks(env, minutesAfter(10), LIST);
		net.siteOnce(SITE_A, 'unreachable', 200);

		await runChecks(env, minutesAfter(15), LIST);

		expect(net.alerts).toEqual([]);
		expect((await readChecks(env))['Site A']?.up).toBe(true);
	});

	it('waits 3 seconds before the retry', async () => {
		vi.setTimerTickMode('manual');
		net.site(SITE_A, 502);
		const run = runChecks(env, T0, LIST.slice(0, 1));
		// Real time, for the run to reach its wait: scheduler isn't faked.
		while (vi.getTimerCount() === 0) await scheduler.wait(1);

		await vi.advanceTimersByTimeAsync(2_999);
		expect(net.fetched).toEqual([SITE_A]);

		await vi.advanceTimersByTimeAsync(1);
		expect(net.fetched).toEqual([SITE_A, SITE_A]);
		await run;
	});

	it('logs each failed try, with the check, which try and what it saw', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		net.siteOnce(SITE_A, 503, 200);
		closedPorts.add('voice.example.com:30033');

		await runChecks(env, T0, LIST);

		expect(log.mock.calls.map(([line]) => line).sort()).toEqual([
			'probe failed: Site A (first): HTTP 503',
			'probe failed: Voice (first): connection refused',
			'probe failed: Voice (retry): connection refused'
		]);
	});

	it('does not alert for a check first seen failing until its third failed run', async () => {
		net.site(SITE_A, 502);

		await runChecks(env, T0, LIST);
		await runChecks(env, minutesAfter(5), LIST);
		expect(net.alerts).toEqual([]);
		expect((await readChecks(env))['Site A']?.up).toBe(true);

		await runChecks(env, minutesAfter(10), LIST);
		expect(net.alerts).toHaveLength(1);
		expect(net.alerts[0]).toContain('Site A');
		expect((await readChecks(env))['Site A']).toMatchObject({
			up: false,
			since: T0.toISOString()
		});
	});

	it('holds a TCP port to the same three runs, and alerts when it comes back', async () => {
		await runChecks(env, T0, LIST);
		closedPorts.add('voice.example.com:30033');

		await runChecks(env, minutesAfter(5), LIST);
		await runChecks(env, minutesAfter(10), LIST);
		expect(net.alerts).toEqual([]);

		await runChecks(env, minutesAfter(15), LIST);
		expect(net.alerts).toHaveLength(1);
		expect(net.alerts[0]).toContain('Voice');
		expect((await readChecks(env))['Voice']?.up).toBe(false);

		closedPorts.clear();
		await runChecks(env, minutesAfter(20), LIST);
		expect(net.alerts).toHaveLength(2);
		expect(net.alerts[1]).toContain('back up after 15 min');
	});

	describe('with state stored before failures were counted', () => {
		const old = (up: boolean) => ({
			up,
			since: minutesAfter(-30).toISOString(),
			detail: up ? 'HTTP 200' : 'HTTP 502'
		});
		const ONLY_A = LIST.slice(0, 1);

		it('counts an up check from zero', async () => {
			await writeChecks(env, { 'Site A': old(true) });
			net.site(SITE_A, 502);

			await runChecks(env, T0, ONLY_A);
			await runChecks(env, minutesAfter(5), ONLY_A);
			expect(net.alerts).toEqual([]);

			await runChecks(env, minutesAfter(10), ONLY_A);
			expect(net.alerts).toHaveLength(1);
			expect((await readChecks(env))['Site A']?.since).toBe(T0.toISOString());
		});

		it('does not write for an up check that stays up', async () => {
			await writeChecks(env, { 'Site A': old(true) });
			const put = vi.spyOn(env.STATUS, 'put');

			await runChecks(env, T0, ONLY_A);

			expect(put).not.toHaveBeenCalled();
		});

		it('keeps a down check down, and alerts once when it comes back', async () => {
			await writeChecks(env, { 'Site A': old(false) });
			net.site(SITE_A, 502);
			await runChecks(env, T0, ONLY_A);
			expect(net.alerts).toEqual([]);
			net.site(SITE_A, 200);

			await runChecks(env, minutesAfter(5), ONLY_A);
			await runChecks(env, minutesAfter(10), ONLY_A);

			expect(net.alerts).toEqual(['🟢 **Site A** is back up after 35 min.']);
		});
	});

	it('still records a change when Discord is down', async () => {
		await runChecks(env, T0, LIST);
		net.discordDown(true);
		net.site(SITE_A, 502);
		vi.spyOn(console, 'error').mockImplementation(() => {});

		await failThreeRuns();

		expect((await readChecks(env))['Site A']?.up).toBe(false);
	});

	it('forgets a check that has left the watch list', async () => {
		await runChecks(env, T0, LIST);

		await runChecks(env, minutesAfter(5), LIST.slice(1));

		expect(Object.keys(await readChecks(env)).sort()).toEqual(['Site B', 'Voice']);
		expect(net.alerts).toEqual([]);
	});
});
