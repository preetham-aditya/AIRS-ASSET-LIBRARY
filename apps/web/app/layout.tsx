import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'AIRS · Asset Library',
  description: 'A curriculum-aware workspace for selecting and reviewing educational 3D models.'
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
