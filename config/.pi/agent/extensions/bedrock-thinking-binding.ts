/**
 * Claude on Bedrock binds thinking signatures to the request prefix (system prompt + tools).
 * When either changes mid-session, replayed thinking blocks are rejected and the session is stuck.
 * Ask the API to drop mismatched blocks instead of failing the request.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BETA = "thinking-binding-controls-2026-08-01";

export default function (pi: ExtensionAPI) {
	pi.on("before_provider_request", (event) => {
		const payload = event.payload as any;
		const fields = payload?.additionalModelRequestFields;
		// Only Bedrock Converse payloads with Claude thinking enabled.
		if (!payload?.modelId || !fields?.thinking || typeof fields.thinking !== "object") return;
		const beta: string[] = Array.isArray(fields.anthropic_beta) ? fields.anthropic_beta : [];
		return {
			...payload,
			additionalModelRequestFields: {
				...fields,
				thinking: { ...fields.thinking, block_binding: { prefix_mismatch_behavior: "drop_block" } },
				anthropic_beta: beta.includes(BETA) ? beta : [...beta, BETA],
			},
		};
	});
}
