/** @type {import('next').NextConfig} */
const nextConfig = {
  async rewrites() {
    return {
      // the company page is the index; the app lives at /app.
      // /about stays as an alias; the old one-screen landing remains at /landing/index.html
      beforeFiles: [
        { source: "/", destination: "/landing/about.html" },
        { source: "/about", destination: "/landing/about.html" },
      ],
    };
  },
};

export default nextConfig;
