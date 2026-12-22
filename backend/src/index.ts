import { createApp } from './app.js';
import { createDatabase } from './db/client.js';
import { seedDatabase } from './db/seed.js';
import { OrderSimulator } from './simulator/orderSimulator.js';

const PORT = Number(process.env.PORT ?? 4000);

const conn = createDatabase();
const seedResult = seedDatabase(conn.db);
console.log(
  `[seed] Loaded ${seedResult.restaurantsCount} restaurants and ${seedResult.dishesCount} dishes.`
);

const simulator = new OrderSimulator(conn.db);
const app = createApp(conn.db, simulator);

const server = app.listen(PORT, () => {
  console.log(`[server] Twiggy Genie backend listening on http://localhost:${PORT}`);
});

function shutdown() {
  simulator.stopAll();
  server.close(() => {
    conn.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
