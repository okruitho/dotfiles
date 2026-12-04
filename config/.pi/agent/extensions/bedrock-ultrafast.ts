/**
 * Ultrafast service tier for Bedrock GPT-6.1 Sol, GPT-6 Astra and GPT-6.2 Astra, with a /ultrafast toggle.
 * GPT-6.2 Sol is left out: Bedrock fails its Ultrafast requests with InternalServerException.
 *
 * Converse rejects "ultrafast" in its own serviceTier field, so it goes through to the model via
 * additionalModelRequestFields. Pi prices calls from catalog (Standard) rates, so Ultrafast
 * messages are re-priced at 6x, or 3x for GPT-6.2 Astra until its promotion ends on 2027-03-01 (Pacific).
 *
 * State lives in PI_BEDROCK_ULTRAFAST (default on; "0"/"off"/"false" disables) because subagents
 * share it: foreground children run in this process and background children inherit the env.
 * Children only load this extension through subagents.defaultSubagentOnlyExtensions.
 */

import { calculateCost, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ENV = "PI_BEDROCK_ULTRAFAST";
const ULTRAFAST_MODELS = /(^|\.)openai\.(gpt-6\.1-sol|gpt-6-astra|gpt-6\.2-astra)$/;
const PROMO_MODELS = /(^|\.)openai\.gpt-6\.2-astra$/;
const PROMO_END = Date.parse("2027-03-01T08:00:00Z");

const priceMultiplier = (modelId: string, at: number) => (PROMO_MODELS.test(modelId) && at < PROMO_END ? 3 : 6);

const isEnabled = () => !/^(0|off|false|no)$/i.test(process.env[ENV]?.trim() ?? "");
const supports = (provider: string | undefined, modelId: string | undefined) =>
	provider === "amazon-bedrock" && !!modelId && ULTRAFAST_MODELS.test(modelId);

function scaledRates(model: Model<any>, multiplier: number): Model<any> {
	const scale = (r: { input: number; output: number; cacheRead: number; cacheWrite: number }) => ({
		input: r.input * multiplier,
		output: r.output * multiplier,
		cacheRead: r.cacheRead * multiplier,
		cacheWrite: r.cacheWrite * multiplier,
	});
	return {
		...model,
		cost: {
			...model.cost,
			...scale(model.cost),
			tiers: model.cost.tiers?.map((tier) => ({ ...tier, ...scale(tier) })),
		},
	};
}

export default function (pi: ExtensionAPI) {
	let lastRequestUltrafast = false;

	const updateStatus = (ctx: ExtensionContext, model = ctx.model) => {
		if (!ctx.hasUI) return;
		const active = isEnabled() && supports(model?.provider, model?.id);
		ctx.ui.setStatus("ultrafast", active ? "⚡ ultrafast" : undefined);
	};

	pi.on("before_provider_request", (event) => {
		const payload = event.payload as any;
		lastRequestUltrafast = isEnabled() && typeof payload?.modelId === "string" && ULTRAFAST_MODELS.test(payload.modelId);
		if (!lastRequestUltrafast) return;
		return {
			...payload,
			additionalModelRequestFields: { ...payload.additionalModelRequestFields, service_tier: "ultrafast" },
		};
	});

	pi.on("message_end", (event, ctx) => {
		const message = event.message as any;
		if (message?.role !== "assistant" || !lastRequestUltrafast || !message.usage) return;
		if (!supports(message.provider, message.model)) return;
		lastRequestUltrafast = false;
		const model = ctx.modelRegistry.find(message.provider, message.model) ?? ctx.model;
		if (!model?.cost) return;
		// Recomputed from tokens rather than scaling the existing cost, so a second load stays correct.
		const usage = { ...message.usage, cost: { ...message.usage.cost } };
		const at = typeof message.timestamp === "number" ? message.timestamp : Date.now();
		calculateCost(scaledRates(model, priceMultiplier(message.model, at)), usage);
		return { message: { ...message, usage } };
	});

	pi.on("session_start", (_event, ctx) => updateStatus(ctx));
	pi.on("model_select", (event, ctx) => updateStatus(ctx, event.model));

	pi.registerCommand("ultrafast", {
		description: "Toggle the Bedrock Ultrafast tier (GPT-6.1 Sol, GPT-6 Astra, GPT-6.2 Astra) for this session and its subagents",
		getArgumentCompletions: (prefix) =>
			["on", "off", "status"].filter((v) => v.startsWith(prefix.trim())).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "on" || arg === "off" || arg === "") {
				const next = arg === "" ? !isEnabled() : arg === "on";
				process.env[ENV] = next ? "1" : "0";
			} else if (arg !== "status") {
				ctx.ui.notify("Usage: /ultrafast [on|off|status]", "warning");
				return;
			}
			updateStatus(ctx);
			const applies = supports(ctx.model?.provider, ctx.model?.id);
			ctx.ui.notify(
				`Ultrafast ${isEnabled() ? "on" : "off"}${applies ? "" : " (current model does not support it)"}. ` +
					"Running background subagents keep the setting they started with.",
				"info",
			);
		},
	});
}
