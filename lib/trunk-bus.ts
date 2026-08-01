// One owner for the work-trunk campaign loop.
//
// The loop lives in pi-trunk; other packages (pi-autopilot) drive it.
// Extensions cannot call each other, and since the split each package
// carries its own COPY of this file — module identity no longer works as
// the rendezvous. The driver therefore lives on globalThis under a
// Symbol.for key: one process, one registry entry, any copy of this module
// reaches the same slot. No driver registered means pi-trunk is not
// loaded: throw, never degrade into a silent no-op.

export type CampaignStatus = {
	active: boolean;
	focus: string | null;
	roam: boolean;
	iteration: number;
};

export type CampaignDriver = {
	// Same argument grammar as `/trunk`: "" | "status" | "on" | "roam" | "off"
	// | a target. One parser, two commands.
	apply(arg: string, ctx: any): void;
	// Same, minus the immediate first iteration: the campaign is live but the
	// loop starts at the next settle, so a caller with its own bootstrap turn
	// runs first and the loop follows it.
	arm(arg: string, ctx: any): void;
	status(): CampaignStatus;
};

const SLOT = Symbol.for("pi.trunk-campaign-driver");

export function registerCampaign(next: CampaignDriver): void {
	(globalThis as any)[SLOT] = next;
}

export function trunkCampaign(): CampaignDriver {
	const driver = (globalThis as any)[SLOT] as CampaignDriver | undefined;
	if (!driver)
		throw new Error("pi-trunk not loaded — no campaign to drive");
	return driver;
}
