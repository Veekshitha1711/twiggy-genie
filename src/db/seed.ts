import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Db } from "./index.js";

const dataDir = join(dirname(fileURLToPath(import.meta.url)), "../../data");

interface RawRestaurant {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
interface RawDish {
  id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

/** Seeds restaurants and dishes from the dataset once (ids kept as-is). */
export async function seedIfEmpty(db: Db): Promise<{ seeded: boolean }> {
  const [{ n }] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM restaurants");
  if (n > 0) return { seeded: false };

  const restaurants: RawRestaurant[] = JSON.parse(readFileSync(join(dataDir, "restaurants.json"), "utf8"));
  const dishes: RawDish[] = JSON.parse(readFileSync(join(dataDir, "dishes.json"), "utf8"));

  await db.tx(async (q) => {
    // Bulk insert from one JSON parameter: one round trip per table, identical on pg and PGlite.
    await q.query(
      `INSERT INTO restaurants (id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band)
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(id text, name text, city text, cuisine text,
            description text, lat float8, lng float8, rating real, open_hours text, is_open bool, price_band int)`,
      [JSON.stringify(restaurants)],
    );
    // Allergens are a JSON list per dish; expand into a text[] in SQL.
    await q.query(
      `INSERT INTO dishes (id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating)
       SELECT d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level,
              ARRAY(SELECT jsonb_array_elements_text(d.allergens)), d.price, d.prep_minutes, d.rating
       FROM jsonb_to_recordset($1::jsonb) AS d(id text, restaurant_id text, name text, veg_type text,
            jain_friendly bool, spice_level int, allergens jsonb, price int, prep_minutes int, rating real)`,
      [JSON.stringify(dishes)],
    );
  });
  return { seeded: true };
}
