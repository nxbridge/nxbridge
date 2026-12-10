import type {UserWindowOrigin} from '../../shared/native-user.js';

export type UserQuestionDestination =
  | {mode:'inline';origin:UserWindowOrigin}
  | {mode:'forward';origin:UserWindowOrigin;waitForHuman?:true}
  | {mode:'held';reason:UserQuestionHold};

export type TaskUserProvenance =
  | {kind:'none'|'stale'|'ambiguous'|'unverified'}
  | {kind:'unique';origin:UserWindowOrigin};

export type UserQuestionHold='user_window_unavailable'|'user_turn_unverified'|'native_form_unavailable'|'native_form_interrupted'|'question_upgrade_required';
export function userQuestionFeedback(reason:UserQuestionHold,deadline:number,resumeOnHuman=false){
  if(resumeOnHuman)return{
    model_text:`held: shown in that window when the user is next there (until ${displayTimestamp(deadline)}). Keep working.`,
    user_text:`问题已保存，你回到那个窗口时再问（${displayTimestamp(deadline)}前有效）`,
  };
  switch(reason){
    case 'user_window_unavailable':return{
      model_text:'not sent: no valid user window. Saved. Re-ask via the member the user talks to when one is back. Keep working.',
      user_text:'问题已保存，暂未发送。请在继续对话的窗口重新提出。',
    };
    case 'user_turn_unverified':return{
      model_text:'not sent: this turn was not verified as typed by the user in this window. Keep working. Ask the responsible member about engineering, or re-ask when the user returns.',
      user_text:'问题已保存。请在你正在使用的窗口重新提出。',
    };
    case 'native_form_unavailable':return{
      model_text:'not sent: no compatible native form for these questions in the verified window. Keep working and re-ask in a supported form if the user decision is still needed.',
      user_text:'当前窗口无法完整显示这份表单，问题已保存。请在支持该表单的窗口重新提出。',
    };
    case 'native_form_interrupted':return{
      model_text:'not answered: the native form closed before the answer was saved. Keep working and re-ask when the user can answer.',
      user_text:'表单已关闭，未收到答案。如仍需决定，请重新提出。',
    };
    case 'question_upgrade_required':return{
      model_text:'not sent: this version cannot forward a new user question. Saved. Reload the integration and re-ask via the member the user talks to. Keep working.',
      user_text:'问题已保存，暂未发送。请重新加载集成后，在继续对话的窗口重新提出。',
    };
  }
}
import {displayTimestamp} from '../../shared/time.js';
