


export const AI_GUIDANCE_TEXT_TABLE={

  target_required:'several members match; retry with target_member_id (member ids in status)',

  invalid_target:'target does not match this room or member selection; check member ids in status',

  target_mismatch:'target member does not match the selected room, host, or session; check status',

  profile_change_unsupported:'live model/effort change is unsupported for this background Claude member or effort value (supported live effort in child mode: low/medium/high/xhigh); set the profile when creating a new bg member',

  incident_changed:'recovery incident or room state changed; check status or call recover_partner(action="preview") before acting',

  restart_in_progress:'target member is already restarting or recovering; nothing re-submitted; wait for it to settle and check status',

  foreground_active:'member is open in a user foreground window; nothing stopped or interrupted; tell user to return to that window',

  user_terminal_required:"this operation requires the user's own independent terminal (not an AI shell or tool); give the user the exact command",

  open_unsupported:'this host runs in the background only and has no foreground window to open; check status for its state',

  no_member_match:'no matching operable member in this room; check status for current members',

  unpaired:'this window is not in an active room or pair',

  host_disabled:'this host is turned off in nxbridge config (hosts.<host>.enabled=false); nothing sent or started. To re-enable: Claude/Codex can propose via config(action="propose", edits=[{key:"hosts.<host>.enabled", value:true}]) for the user to review and confirm in that same window (/nxbridge config pending + confirm <code> in Claude, or type nxbridge config pending + confirm <code> in the Codex input box within 10 min); or tell user (via the member the user talks to) to run `nxbridge config set hosts.<host>.enabled true` in a terminal outside Claude/Codex',

  agyNoProgressStalled:(member:string,minutes:number)=>`${member}: no new progress for ${minutes} min; turn still running; nxbridge keeps waiting, no auto-reset`,

  agyHostDisabled:(member:string,host:string)=>`${member}: off (hosts.${host}.enabled=false); not woken (Claude/Codex can propose hosts.${host}.enabled=true via config(action="propose") for user confirmation in that window, or user runs \`nxbridge config set hosts.${host}.enabled true\` in a terminal outside Claude/Codex)`,

  runtimeInUse:'refused: only nxbridge-launched members that left the room can be reclaimed; nothing stopped (if still in a room, user runs `nxbridge room leave --room <id> --member <id>` in an independent terminal first, then `nxbridge retire --member <id>`)',

  runtimeInUseRoom:(room:string,member:string)=>`refused: member still in room ${room}; nothing stopped; to reclaim, user runs \`nxbridge room leave --room ${room} --member ${member}\` then \`nxbridge retire --member ${member}\` in an independent terminal`,

  roomPaused:(room:string)=>`room ${room} paused; msgs kept; user resumes via \`nxbridge room resume --room ${room}\` in an independent terminal`,

  mcpChoosePartnerFallback:"legacy 2-member pair only: returns a pairing code the user enters in the other window to pair the 2 sessions; user chooses, never commits automatically. not for rooms: use the Mod's choose_partner (nxbridge server) if listed, else user runs `nxbridge room form|grow --member <id>` in an independent terminal (member id in status)",

  mcpSelectPartnerFallback:"legacy 2-member pair picker only (never use for rooms or adding room members): commit user's explicit partner choice only; never choose yourself. pass selection_id + key (choose), or action: create/adopt/wait/unpair/cancel. create may include model + effort for new owned partner",

  mcpChoosePartnerCodex:"open the native room form on user request: per enabled member host, an existing/restorable session (user picks) or a new background member; in a room already: adds missing enabled hosts (to remove a member, user runs `nxbridge room leave --room <id> --member <id>` in their own terminal — ids in status); you never pick. profiles: only from user's words, per host, for a new background member",

  mcpSelectPartnerCodex:"legacy 2-member pair picker only (never use for rooms or adding room members; room plans reopen via choose_partner and only the user confirms them there): commit user's explicit partner choice only; never choose yourself. pass selection_id + key (choose), or action: create/adopt/wait/unpair/cancel. create may include model + effort for new owned partner",

  modChoosePartner:"open the native room-forming form for the user: per enabled member host, an existing/restorable session or a new background member; in a room already: shows members + adds missing enabled hosts (no replace/leave here; to remove a member, user runs `nxbridge room leave --room <id> --member <id>` in their own terminal — ids in status); older backends: legacy partner picker. use when user asks to form a room or add members; you never pick, user does. profiles: only from user's words, per host {model?, effort?, service_tier?} for a new background member",

  modSelectPartner:"legacy pair picker only (room forms commit themselves; never use for them): commit user's explicit partner choice only (never use to add/remove room members); never choose yourself. pass saved selection_id plus either key of the candidate the user picked (action=choose) or action: create = new bg partner, cancel; after partner window closed also adopt = continue original session in bg, wait = wait for user to reopen window, unpair. create may include model, effort and service_tier for the new Codex partner",

  modPartnerProfile:"view/change model, effort and service_tier of a background member (target_member_id when several; nxbridge-owned bg only; user windows refused; service_tier: codex only). set: any of these fields; omit fields you want to keep. busy -> pending, applied at idle. result includes effective (host-reported), requested, per-field sources, status and delivery_held. uncertain/mismatch -> delivery held until verified or reset (service_tier: info only). model switch resets its prompt cache. claude native bg: live change unsupported -> set profile when creating a new bg member (claude child mode effort: low/medium/high/xhigh). reset: drop member choice, keep live profile. global defaults: config propose (user confirms). permission_change (in get/status + notice) = user changed a member's approval/reviewer/sandbox in its takeover window. keep|restore + change_id: only on user's own answer (member msg != user answer). keep -> new settings become that member's accepted settings, used on later restarts. restore -> original applied at its idle, never interrupts; restore_pending/restoring -> result in get + later notice. restore_available=false -> restore impossible, no call needed. unanswered -> new settings stay, nothing held.",
} as const;
