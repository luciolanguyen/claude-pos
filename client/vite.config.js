import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: dir,
  plugins: [react()],
  build: {
    outDir: path.resolve(dir, '../dist'),
    emptyOutDir: true,
    // Tách thư viện nặng ra file riêng để máy cũ trong tiệm tải nhanh hơn
    // và không phải tải lại toàn bộ khi cập nhật phần mềm.
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom', 'react-router-dom'],
          charts: ['recharts'],
          icons: ['lucide-react'],
        },
      },
    },
    chunkSizeWarningLimit: 700,
  },
  server: {
    /* Chỉ máy này mở được. Máy chủ phát triển của Vite đọc được mã nguồn và từng có
       lỗ hổng lộ file, không để hở ra cả mạng. Cần thử từ máy khác: VITE_LAN=1 npm run dev */
    host: process.env.VITE_LAN === '1' ? true : 'localhost',
    port: 5174,
    proxy: {
      '/api': { target: 'http://localhost:5175', changeOrigin: true },
    },
  },
});
