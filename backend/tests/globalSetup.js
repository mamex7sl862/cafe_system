import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config();

const TEST_DB_NAME = 'cafe_system_test';

export async function setup() {
  const adminClient = new pg.Client({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    database: 'postgres',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD,
  });

  await adminClient.connect();
  try {
    const { rows } = await adminClient.query(
      `SELECT 1 FROM pg_database WHERE datname = $1`,
      [TEST_DB_NAME]
    );
    if (rows.length === 0) {
      await adminClient.query(`CREATE DATABASE ${TEST_DB_NAME}`);
    }
  } finally {
    await adminClient.end();
  }
}
