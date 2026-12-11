/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Knowledge document uploads go through a server action; the backend's own limit is 10 MB per file.
  experimental: { serverActions: { bodySizeLimit: '11mb' } },
};

export default nextConfig;
