// One owner for the work-trunk campaign loop.
//
// The loop lives in the worktrunk capability; other capabilities (autopilot)
// drive it. Extensions cannot call each other, but they share this module
// instance — same resolved path, one ESM realm — so worktrunk registers its
// driver here and a controller asks for it. No driver registered means the
// capability is not loaded: throw, never degrade into a silent no-op.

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

let driver: CampaignDriver | null = null;

export function registerCampaign(next: CampaignDriver): void {
	driver = next;
}

export function trunkCampaign(): CampaignDriver {
	if (!driver)
		throw new Error("worktrunk capability not loaded — no campaign to drive");
	return driver;
}
