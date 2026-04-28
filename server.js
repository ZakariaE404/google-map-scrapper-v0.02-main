import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import cors from 'cors';
import { startScraping } from './scraper.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
app.use(cors());
app.use(express.static(join(__dirname, 'public')));
app.use(express.json());

const httpServer = createServer(app);
const io = new Server(httpServer, {
    cors: { origin: '*' }
});

// Manage socket connections
io.on('connection', (socket) => {
    socket.on('start_scrape', async (data) => {
        const { keyword, keywords, filterWebsites } = data;
        const doFilter = filterWebsites !== undefined ? filterWebsites : true;
        let kwArray = keywords || [];
        
        // If it's a comma-separated string from the old frontend
        if (!keywords && keyword) {
            kwArray = keyword.split(',').map(k => k.trim()).filter(k => k);
        }

        if (kwArray.length === 0) {
            socket.emit('log', '❌ Error: Keyword(s) required.');
            return;
        }

        try {
            // Run the scraper and capture the returned data array
            const results = await startScraping(kwArray, doFilter, (msg) => {
                socket.emit('log', msg);
                console.log(msg); // also log to Node console
            });

            // Display the beautiful table report in the Node Terminal
            console.log("\n========================================================");
            console.log(` ✅ SCRAPING COMPLETE! TARGET: "${kwArray.join(', ')}"`);
            console.log("========================================================");
            
            if (results && results.length > 0) {
                const tableData = results.map(r => ({
                    Name: r.name.length > 30 ? r.name.substring(0, 27) + "..." : r.name,
                    Phone: r.phone,
                    WhatsApp: r.whatsapp !== 'N/A' ? r.whatsapp : 'NONE',
                    Website: r.website !== 'N/A' ? 'Yes' : 'No'
                }));
                console.table(tableData);
                console.log(`\n🎉 Collected ${results.length} total qualified leads across all keywords.`);
            } else {
                console.log("⚠️ No qualified leads found.");
            }
            console.log("========================================================\n");

            socket.emit('done');
        } catch (error) {
            console.error(error);
            socket.emit('log', `❌ FATAL ERROR: ${error.message}`);
            socket.emit('done');
        }
    });
});

// Fallback to serve the index.html for all other routes
app.get('*', (req, res) => {
    res.sendFile(join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
    console.log(`\n===========================================`);
    console.log(`🚀 STANDALONE SCRAPER READY!`);
    console.log(`📡 Server running on http://localhost:${PORT}`);
    console.log(`===========================================\n`);
});
