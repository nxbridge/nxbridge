import {z} from 'zod';
import {nativeSessionSchema,nativeImageReceiverSchema,memberRulesGapSchema} from '../../integration/mod/mod-protocol.js';
import {HOSTS} from '../../shared/host-metadata.js';

export const text=z.string().min(1).max(262144);
export const host=z.enum(HOSTS);
export const actorSchema=z.object({host,memberId:text.optional(),sessionId:text,callId:text,via:z.string().optional(),turnId:text.optional(),binding:z.object({key:text,epoch:text}).optional(),formationCapability:z.literal([1,2]).optional(),formationForm:z.boolean().optional()});
const roomSelector=z.string().trim().min(1).max(512);
export const roomResolutionIds=z.array(roomSelector).min(1).max(32);
export const roomSendSchema=z.object({
  actor:actorSchema,message:z.string().max(262144).default(''),to:z.union([roomSelector,z.array(roomSelector).min(1)]).optional(),
  in_reply_to:roomSelector.optional(),reply_expected:z.boolean().optional(),close_topic:z.boolean().optional(),
  resolves:roomResolutionIds.optional(),required_responders:z.array(roomSelector).min(1).optional(),
  image_refs:z.array(roomSelector).optional(),intent:z.literal('progress').optional()
});
export const roomReadSchema=z.object({
  actor:actorSchema,message_ids:z.array(roomSelector).min(1).max(100).optional(),
  before:z.number().int().positive().optional(),limit:z.number().int().min(1).max(100).optional()
});
export const roomReceiptSchema=z.object({id:z.string().uuid(),anchor:text});
const captureImageSchema=z.object({sourceImageId:z.string().min(1).max(512),label:z.string().max(4096),mediaType:z.string().min(1).max(128)});
export const imageCaptureSchema=z.discriminatedUnion('phase',[
  z.object({phase:z.literal('capture'),images:z.array(captureImageSchema.extend({data:z.string()})).min(1).max(8)}),
  z.object({phase:z.literal('begin'),images:z.array(captureImageSchema.extend({byteLength:z.number().int().positive()})).min(1).max(8)}),
  z.object({phase:z.literal('chunk'),uploadId:z.string().uuid(),imageIndex:z.number().int().nonnegative(),offset:z.number().int().nonnegative(),data:z.string()}),
  z.object({phase:z.literal('finish'),uploadId:z.string().uuid()}),
]);
export const targetSchema=z.object({actor:actorSchema.optional(),pair_id:text.optional(),peer_id:text.optional(),session_id:text.optional(),native:z.object({host,pid:z.number().int().positive(),procStart:text}).optional()});
export const profileSchema=z.object({model:z.string().min(1).nullable().optional(),effort:z.union([z.string().min(1),z.number().finite()]).nullable().optional(),serviceTier:z.string().min(1).nullable().optional()});
export const processSchema=z.object({pid:z.number().int().positive(),procStart:text});
export const windowProcessSchema=processSchema.extend({generationFormat:z.enum(['win-filetime','linux-starttime','darwin-lstart']).optional()});
export const windowReportSchema=z.object({controller:windowProcessSchema,entry:windowProcessSchema.optional(),outcome:z.enum(['not_started','waited'])});

export const hookClientSchema=z.object({
  hook_pid:z.number().int().positive(),config_home:text,config_home_explicit:z.boolean().optional(),cwd:text,
  started_at:z.number().finite(),monotonic_start_ms:z.number().finite().nonnegative().optional(),

  elapsed_ms:z.number().finite().transform(value=>value<0?null:value),input:z.record(z.string(),z.unknown()),
});
export const mcpHookClientSchema=hookClientSchema.extend({thread_id:text,room_capability:z.literal(1).optional().catch(undefined),
  image_hook_projection:z.literal(1).optional().catch(undefined),mcp_namespace:z.enum(['nxbridge','claude']).optional(),mcp_form:z.boolean().optional()});
export const claudeHookClientSchema=hookClientSchema.extend({messaging_socket:text.optional(),owned_launch:z.object({peerId:z.string().uuid(),launchId:z.string().uuid()}).optional()});
export const claudeSessionEndSchema=hookClientSchema.pick({hook_pid:true,config_home:true,started_at:true,monotonic_start_ms:true}).extend({
  session_id:text,reason:z.string().max(64).optional(),binding:actorSchema.shape.binding,boundary_started_at:z.number().finite().optional(),
});
export const registerSchema=z.object({host,sessionId:text,cwd:text,name:z.string().optional(),kind:z.enum(['root','subagent','fork','unknown']).optional(),parentId:z.string().optional(),permission:z.enum(['prompting','bypass','unknown']).optional(),state:z.enum(['ready','busy','needsHuman','offline','unknown','paused','starting']).optional(),replyContract:z.literal(1).optional(),contextStart:z.boolean().optional(),contextReason:z.enum(['reset','switch','fork','unknown']).optional(),endpoint:z.object({epoch:text,mode:z.enum(['app-server','embedded','claude-inbox','agy-acp']),address:z.string(),pid:z.number().int().positive().nullable(),procStart:z.string().nullable(),generationFormat:windowProcessSchema.shape.generationFormat,roomCapability:z.literal(1).optional().catch(undefined),neutralRulesCapability:z.literal(1).optional().catch(undefined),neutralRulesRevision:z.string().min(1).max(128).optional(),neutralRulesGap:memberRulesGapSchema.optional().catch(undefined),imageReceiver:nativeImageReceiverSchema.optional().catch(undefined),codexPermission:z.object({sandbox:z.string().optional(),approval:z.enum(['prompting','bypass','unknown']).optional(),autoReview:z.boolean().optional()}).optional(),questionSupport:z.boolean().optional(),mcpNamespace:z.enum(['nxbridge','claude']).optional(),mcpForm:z.boolean().optional(),configHome:text.optional(),configHomeExplicit:z.boolean().optional(),launchProfileId:text.optional(),native:processSchema.optional(),bridge:windowProcessSchema.optional(),runtimeId:text.optional(),processKind:z.enum(['foreground','app-server']).optional(),nativeSession:nativeSessionSchema.optional(),daemon:z.object({address:z.string(),rootSessionId:text.optional(),forkedFromId:text.optional(),sandbox:z.string().optional(),approval:z.enum(['prompting','bypass','unknown']).optional(),autoReview:z.boolean().optional()}).optional()})});
export const runtimeRouteSchema=registerSchema.shape.endpoint.pick({mode:true,address:true,epoch:true,runtimeId:true,pid:true,procStart:true});
export const refreshConsentSchema=z.object({peer_id:z.string().uuid(),accept_unconfirmed:z.string().regex(/^[0-9a-f]{24}$/)});
export const restartSchema=targetSchema.extend({target_member_id:text.optional(),expected_membership_id:text.optional(),partner:z.literal(true).optional(),expected_runtime:runtimeRouteSchema.optional(),preserve_pause:z.literal(true).optional(),hooks_refresh:z.literal(true).optional()});
export const modDiagnosticsSchema=z.object({consecutive:z.number().int().positive(),last_error:z.object({op:z.enum(['observe','state']),code:z.string().min(1).max(128),at:z.number().finite().nonnegative()})});
export const modReadDiagnosticsSchema=z.object({last_error:z.object({op:z.enum(['status','room-status']),code:z.string().min(1).max(128),at:z.number().finite().nonnegative()})});
export const mcpRegisterSchema=registerSchema.extend(profileSchema.shape).extend({expectedBinding:actorSchema.shape.binding,boundaryStartedAt:z.number().finite().optional(),context_key:text.optional()});
export const questionDiagnosticsSchema=z.array(z.object({at:z.number().finite().nonnegative(),p:z.enum(['submit','append','start','reset','ask']),kind:z.string().max(64).optional(),id:z.string().max(256).optional(),r:z.enum(['ok','no_uuid','no_candidate','body_mismatch','origin_error','not_peer']).optional(),code:z.string().max(64).optional(),inTurn:z.boolean().optional(),candidate:z.boolean().optional(),uuid:z.boolean().optional(),source:z.boolean().optional()})).max(12);
