import { launchProfilesFile, profileState, updateUserProfile, type LaunchProfile } from '../../hosts/launch-profiles.js';
import { atomicJson } from '../../shared/files.js';

export function saveUserProfile(home:string,profile:LaunchProfile):LaunchProfile{
  const state=profileState(home);
  updateUserProfile(state,profile);
  atomicJson(launchProfilesFile(home),state);
  return profile;
}
