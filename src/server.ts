import { createApp } from "./app.js";
import { openDatabase } from "./db.js";

const PORT = Number(process.env.PORT ?? 3000);
const db = openDatabase();
const app = createApp(db);

app.listen(PORT, () => {
  console.log(`KindleFeed listening at http://127.0.0.1:${PORT}/`);
});
