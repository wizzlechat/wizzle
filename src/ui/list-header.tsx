import { useRouter } from 'expo-router';
import { useSyncExternalStore } from 'react';
import { Platform, Text as NativeText, type ColorValue } from 'react-native';
import { Button, XStack, YStack } from 'tamagui';
import { useConnection } from '../relay/connection.ts';
import { useStore } from '../store/index.ts';
import { Cards, Gear, Plug, Plus } from './icons.tsx';
import { PhaseDot } from './status.tsx';

// The conversation list's open page, shared with its header so the add button matches it.
let page = 0;
const pageListeners = new Set<() => void>();

export function setListPage(next: number): void {
  if (next === page) return;
  page = next;
  for (const listener of pageListeners) listener();
}

function subscribePage(listener: () => void): () => void {
  pageListeners.add(listener);
  return () => void pageListeners.delete(listener);
}

const readPage = (): number => page;

export function useListPage(): number {
  return useSyncExternalStore(subscribePage, readPage, readPage);
}

// The native header's own title type, with the dot slot mirrored on the right so the name stays centered.
const TITLE_STYLE = Platform.select({ ios: { fontSize: 17, fontWeight: '600' as const }, default: { fontSize: 20, fontWeight: '500' as const } });

export function BridgeTitle({ title, color }: { title: string; color?: ColorValue }) {
  const { phase } = useConnection();
  return (
    <XStack items="center" gap="$2">
      <PhaseDot phase={phase} />
      <NativeText numberOfLines={1} style={[TITLE_STYLE, { color }]}>
        {title}
      </NativeText>
      <YStack width={8} />
    </XStack>
  );
}

export function BridgeButton() {
  const router = useRouter();
  return <Button size="$3" circular chromeless scaleIcon={1.3} aria-label="Switch bridge" icon={<Plug />} onPress={() => router.push('/installs')} />;
}

export function ListActions() {
  const router = useRouter();
  const { capabilities } = useStore();
  const open = useListPage();
  const onRooms = capabilities?.rooms === true && open === 1;
  return (
    <XStack items="center">
      <Button size="$3" circular chromeless scaleIcon={1.3} aria-label="Elements" icon={<Cards />} onPress={() => router.push('/elements')} />
      {onRooms ? (
        <Button size="$3" circular chromeless scaleIcon={1.3} aria-label="New room" icon={<Plus size={22} />} onPress={() => router.push('/create-room')} />
      ) : capabilities?.createAgent === true ? (
        <Button size="$3" circular chromeless scaleIcon={1.3} aria-label="New agent" icon={<Plus size={22} />} onPress={() => router.push('/create-agent')} />
      ) : null}
      <Button size="$3" circular chromeless scaleIcon={1.3} aria-label="Settings" icon={<Gear />} onPress={() => router.push('/settings')} />
    </XStack>
  );
}
