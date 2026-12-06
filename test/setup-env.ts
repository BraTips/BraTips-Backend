process.env.MONGODB_URI ||= 'mongodb://127.0.0.1:27017/test';
process.env.JWT_ACCESS_SECRET ||= 'x'.repeat(40);
process.env.JWT_REFRESH_SECRET ||= 'y'.repeat(40);
process.env.WEB_URL ||= 'http://localhost:5173';
process.env.ADMIN_URL ||= 'http://localhost:5174';
process.env.ADMIN_BOOTSTRAP_EMAIL ||= 'a@b.co';
process.env.ADMIN_BOOTSTRAP_PASSWORD ||= 'passwordpassword';
process.env.ADMIN_BOOTSTRAP_NAME ||= 'Admin';

