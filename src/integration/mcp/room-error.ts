import {roomErrorText,roomCodeScope,type RoomErrorParams} from '../room-copy.js';
import {modelError} from './model-error.js';
import {BridgeError} from '../../shared/errors.js';


export function pairOnlyRoomError(roomId:string,memberId:string,selection=false):BridgeError{
  const code=selection?'room_select_partner':'room_member_not_pair',room_params={room_id:roomId,member_id:memberId};
  const text=roomErrorText(code,room_params)!;
  return Object.assign(new BridgeError(code,text.user!),{model_message:text.model,user_text:text.user,room_params});
}


export function modelRoomError(error:unknown,room:()=>boolean=()=>false):ReturnType<typeof modelError>{
  const result=modelError(error);
  const params=(error as {room_params?:RoomErrorParams}|null)?.room_params;
  const scope=roomCodeScope(result.code);
  const text=scope==='pair_valid'||scope==='room_only'||scope==='room_context'&&room()?roomErrorText(result.code,params):undefined;
  return text?{...result,message:text.model,...(text.user?{user_text:text.user}:{})}:result;
}
