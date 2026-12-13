import type { Metadata } from 'next';
import { Inter } from 'next/font/google';
import { cookies } from 'next/headers';
import { ClerkProvider } from '@clerk/nextjs';
import { ThemeProvider } from '@/components/theme';
import { clerkAppearance } from '@/lib/clerk-appearance';
import { parseTheme, THEME_COOKIE } from '@/lib/theme';
import './globals.css';

const inter = Inter({ subsets: ['latin'], variable: '--font-inter' });

export const metadata: Metadata = {
  title: 'BRAYN',
  description: 'AI-native customer intelligence and business action platform.',
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  return (
    <ClerkProvider appearance={clerkAppearance}>
      <html lang="en" className={`${inter.variable}`} data-theme={theme}>
        <body className="font-sans">
          <ThemeProvider initial={theme}>{children}</ThemeProvider>
        </body>
      </html>
    </ClerkProvider>
  );
}
