import {roomErrorText,roomCodeScope,type RoomErrorParams} from '../room-copy.js';
import {modelError} from './model-error.js';


export function modelRoomError(error:unknown,room:()=>boolean=()=>false):ReturnType<typeof modelError>{
  const result=modelError(error);
  const params=(error as {room_params?:RoomErrorParams}|null)?.room_params;
  const scope=roomCodeScope(result.code);
  const text=scope==='pair_valid'||scope==='room_only'||scope==='room_context'&&room()?roomErrorText(result.code,params):undefined;
  return text?{...result,message:text.model,...(text.user?{user_text:text.user}:{})}:result;
}
