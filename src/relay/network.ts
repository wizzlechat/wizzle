import NetInfo from '@react-native-community/netinfo';
import { connection } from './connection.ts';

// Only change events are used; the library's own reachability request to a third party stays off.
NetInfo.configure({ reachabilityShouldRun: () => false });

// A new network path skips the reconnect backoff and checks the open socket; it never blocks a send.
export function watchNetwork(): () => void {
  return NetInfo.addEventListener((state) => connection.networkChanged(state.isConnected === false));
}
