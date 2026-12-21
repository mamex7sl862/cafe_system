import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { pool, closePool } from '../config/db.js';

const __filename = fileURLToPath(import.meta.url);

// Initial development accounts with 6-digit PINs assigned by admin/owner
export const SEED_USERS = [
  { name: 'Abebe Kebede', username: 'owner', role: 'owner', pin: '100001' },
  { name: 'Sara Tesfaye', username: 'cashier', role: 'cashier', pin: '200002' },
  { name: 'Dawit Bekele', username: 'ordertaker', role: 'order_taker', pin: '300003' },
  { name: 'Tigist Alemu', username: 'waiter1', role: 'waiter', pin: '400004' },
  { name: 'Yonas Girma', username: 'delivery1', role: 'delivery', pin: '500005' },
];

// Prices in Ethiopian Birr (ETB)
export const SEED_MENU_ITEMS = [
  // Breakfast
  { name: 'Ful Medames', category: 'breakfast', price: 120.0, available: true },
  { name: 'Chechebsa', category: 'breakfast', price: 150.0, available: true },
  { name: 'Firfir', category: 'breakfast', price: 140.0, available: true },
  { name: 'Scrambled Eggs & Bread', category: 'breakfast', price: 130.0, available: true },

  // Lunch
  { name: 'Shiro Wot', category: 'lunch', price: 160.0, available: true },
  { name: 'Tibs', category: 'lunch', price: 280.0, available: true },
  { name: 'Spaghetti Bolognese', category: 'lunch', price: 200.0, available: true },
  { name: 'Club Sandwich', category: 'lunch', price: 220.0, available: true },

  // Hot Drinks
  { name: 'Macchiato', category: 'hot_drinks', price: 45.0, available: true },
  { name: 'Traditional Coffee (Buna)', category: 'hot_drinks', price: 35.0, available: true },
  { name: 'Spiced Tea (Shai)', category: 'hot_drinks', price: 30.0, available: true },
  { name: 'Hot Chocolate', category: 'hot_drinks', price: 60.0, available: true },

  // Snacks
  { name: 'Sambusa', category: 'snacks', price: 40.0, available: true },
  { name: 'French Fries', category: 'snacks', price: 110.0, available: true },
  { name: 'Croissant', category: 'snacks', price: 85.0, available: true },
  { name: 'Cake Slice', category: 'snacks', price: 95.0, available: false },
];

export async function runSeed() {
  const client = await pool.connect();
  let usersInserted = 0;
  let menuInserted = 0;

  try {
    await client.query('BEGIN');

    for (const user of SEED_USERS) {
      const pinHash = await bcrypt.hash(user.pin, 10);
      const res = await client.query(
        `
        INSERT INTO users (name, username, role, pin_hash)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (LOWER(username)) DO NOTHING
        `,
        [user.name, user.username, user.role, pinHash]
      );
      usersInserted += res.rowCount;
    }

    for (const item of SEED_MENU_ITEMS) {
      const res = await client.query(
        `
        INSERT INTO menu_items (name, category, price, available)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (name) DO NOTHING
        `,
        [item.name, item.category, item.price, item.available]
      );
      menuInserted += res.rowCount;
    }

    await client.query('COMMIT');
    return { usersInserted, menuInserted };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isDirectRun) {
  runSeed()
    .then(({ usersInserted, menuInserted }) => {
      console.log(`Seed complete. Users added: ${usersInserted}, menu items added: ${menuInserted}.`);
    })
    .catch((err) => {
      console.error('Seed failed:', err.message);
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
