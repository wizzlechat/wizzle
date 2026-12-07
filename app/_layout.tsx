import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo, useRef } from 'react';
import { AppState, useColorScheme, type ColorValue } from 'react-native';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { TamaguiProvider, useTheme } from 'tamagui';
import { clearDelivered, startPush } from '../src/push';
import { connection, useConnection } from '../src/relay/connection';
import { watchNetwork } from '../src/relay/network';
import { startStore, store } from '../src/store';
import { useAppearance } from '../src/ui/appearance';
import { useAppFonts } from '../src/ui/fonts';
import { BridgeButton, BridgeTitle, ListActions } from '../src/ui/list-header';
import { tamaguiConfig } from '../tamagui.config';

// useColorScheme also reports null or unspecified, and treating those as light flips every screen
// and the native header for that frame, so the last real answer is kept instead.
function useScheme(): 'light' | 'dark' {
  const scheme = useColorScheme();
  const appearance = useAppearance();
  const last = useRef<'light' | 'dark'>('light');
  if (scheme === 'light' || scheme === 'dark') last.current = scheme;
  return appearance === 'system' ? last.current : appearance;
}

export default function RootLayout() {
  const scheme = useScheme();
  const fontsReady = useAppFonts();
  useEffect(() => {
    const stopStore = startStore();
    connection.start();
    const stopPush = startPush();
    const stopNetwork = watchNetwork();
    // Background closes the socket so the relay pushes instead of writing to an app that is gone.
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        connection.suspend();
        store.flush();
      }
      if (state === 'active') {
        connection.resume();
        connection.wake();
        clearDelivered();
      }
    });
    return () => {
      sub.remove();
      stopNetwork();
      stopPush();
      stopStore();
    };
  }, []);
  if (!fontsReady) return null;
  return (
    <KeyboardProvider>
      <TamaguiProvider config={tamaguiConfig} defaultTheme={scheme}>
        <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
        <RootStack scheme={scheme} />
      </TamaguiProvider>
    </KeyboardProvider>
  );
}

// The native header takes its colors from the Tamagui theme so it matches the screens. The stack's
// native container sits behind the screens and shows when a back swipe springs past the edge.
function RootStack({ scheme }: { scheme: 'light' | 'dark' }) {
  const theme = useTheme();
  const appearance = useAppearance();
  const background = theme.background.val;
  const navTheme = useMemo(() => {
    const base = scheme === 'dark' ? DarkTheme : DefaultTheme;
    return { ...base, colors: { ...base.colors, background } };
  }, [scheme, background]);
  // The list's header is whole from the first render; one added after mount animates into the bar.
  const bridgeName = useConnection().pairing?.name ?? 'wizzle';
  const listOptions = useMemo(
    () => ({
      title: bridgeName,
      headerTitle: ({ children, tintColor }: { children: string; tintColor?: ColorValue }) => <BridgeTitle title={children} color={tintColor} />,
      headerLeft: () => <BridgeButton />,
      headerRight: () => <ListActions />,
    }),
    [bridgeName],
  );
  return (
    <ThemeProvider value={navTheme}>
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: theme.background.val },
          headerTintColor: theme.color.val,
          headerBackButtonDisplayMode: 'minimal',
          contentStyle: { backgroundColor: theme.background.val },
          // On System the native bar takes light or dark from iOS instead of being forced from the JS theme.
          unstable_nativeProps: {
            headerConfig: { experimental_userInterfaceStyle: appearance === 'system' ? 'unspecified' : scheme },
          },
        }}
      >
        <Stack.Screen name="index" options={listOptions} />
        {/* An element and an agent's profile open over whatever linked to them. */}
        <Stack.Screen name="element" options={{ presentation: 'modal' }} />
        <Stack.Screen name="profile" options={({ route }) => ({ presentation: 'modal', title: paramTitle(route.params) })} />
        <Stack.Screen name="chat/[conv]" options={({ route }) => ({ title: paramTitle(route.params) })} />
        <Stack.Screen name="tasks" options={({ route }) => ({ title: paramTitle(route.params) })} />
      </Stack>
    </ThemeProvider>
  );
}

// The link that opened the screen carries its title, so the first frame shows that and not the route name.
function paramTitle(params: object | undefined): string {
  return (params as { title?: string } | undefined)?.title ?? '';
}
