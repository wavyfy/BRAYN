/** Clerk's own widgets follow the app tokens, so they change with the theme without a second theme setting. */
const token = (name: string) => `rgb(var(--${name}))`;

export const clerkAppearance = {
  variables: {
    colorPrimary: token('primary'),
    colorPrimaryForeground: token('primary-foreground'),
    colorBackground: token('surface-elevated'),
    colorForeground: token('foreground'),
    colorMuted: token('subtle'),
    colorMutedForeground: token('muted-foreground'),
    colorInput: token('surface'),
    colorInputForeground: token('foreground'),
    colorNeutral: token('foreground'),
    colorRing: token('focus'),
    colorDanger: token('danger'),
    colorSuccess: token('success'),
    colorWarning: token('warning'),
  },
};
