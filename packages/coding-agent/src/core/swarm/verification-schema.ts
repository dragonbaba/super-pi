import { Type, type Static } from "typebox";
import { MAX_ADDRESS_CHARS, MAX_FIELD_CHARS } from "../tasks/assignment-limits.ts";
import { POST_BYTES } from "./protocol.ts";

// Fixed bounds keep a complete request and all exit observations within one board page.
export const MAX_CHECKS = 4;
export const requestIdSchema = Type.String({ minLength: 1, maxLength: MAX_ADDRESS_CHARS });
const field = Type.String({ minLength: 1, maxLength: MAX_FIELD_CHARS });
export const failureCauseSchema = Type.Union([
	Type.Literal("implementation"), Type.Literal("test"), Type.Literal("environment"),
	Type.Literal("requirements"), Type.Literal("workspace"), Type.Literal("intermittent"),
]);
export type FailureCause = Static<typeof failureCauseSchema>;
export const commandsSchema = Type.Array(Type.Object({
	tool: Type.Union([Type.Literal("bash"), Type.Literal("powershell")]),
	command: Type.String({ minLength: 1, maxLength: POST_BYTES }),
	cwd: Type.String({ minLength: 1, maxLength: MAX_FIELD_CHARS, description: "Workspace-relative. Use . for the project root." }),
}, { additionalProperties: false }), { minItems: 1, maxItems: MAX_CHECKS,
	description: "Group compatible checks on the same inputs in execution order. Later commands stay pending if a check fails." });
export const sourceIdSchema = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
	description: "User instruction number from the coordinator. Never overrides user restrictions." });
export const criterionSchema = Type.Object({
	sourceId: sourceIdSchema, name: requestIdSchema,
	kind: Type.Union([Type.Literal("exit_zero"), Type.Literal("stable_candidate"), Type.Literal("rss_growth")]),
	evidenceId: Type.Optional(Type.String({ ...requestIdSchema, description: "Matching source-bound requestId or, for RSS, observationId. Omit until available." })),
	version: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Use the current version when linking new evidence." })),
}, { additionalProperties: false });
export type Criterion = Static<typeof criterionSchema>;
export const verificationSchema = Type.Object({
	requestId: requestIdSchema, commands: commandsSchema,
	sourceId: Type.Optional(Type.Integer({ ...sourceIdSchema, description: "Use the sourceId given by the coordinator. Only an unchanged initial instruction defaults automatically. Never guess a number." })),
	dependsOn: Type.Optional(Type.Array(requestIdSchema, { minItems: 1,
		description: "Earlier completed verification request IDs used as evidence. Include only actual dependencies." })),
	inputs: Type.Array(field, { minItems: 1, maxItems: 16,
		description: "Candidate files for authorized reads. Native verification hashes entire text or binary files. Custom readers must return complete text. Host modes accept external paths. Sandbox inputs must be workspace-relative." }),
	expectedCheck: Type.String({ minLength: 1, maxLength: MAX_FIELD_CHARS,
		description: "Proposed check for coordinator review. Cannot define or relax user requirements." }),
	purpose: field,
}, { additionalProperties: false });
export type VerificationSpec = Static<typeof verificationSchema>;
export type CheckCommand = VerificationSpec["commands"][number];
