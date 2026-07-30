/** @type {import('next').NextConfig} */
const nextConfig = {
  async rewrites() {
    return {
      // the marketing landing is the index; the app lives at /app
      beforeFiles: [{ source: "/", destination: "/landing/index.html" }],
    };
  },
};

export default nextConfig;
