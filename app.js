const express = require('express');
const Database = require('better-sqlite3');
const { v4: uuidv4 } = require('uuid');


const app = express();
app.use(express.json()); // บอกให้ Server เข้าใจข้อมูลแบบ JSON

const cors = require('cors');
app.use(cors()); // ปลดล็อกให้หน้าเว็บเรียกใช้ API ได้

// 1. เชื่อมต่อ Database
// แก้ไขบรรทัดที่เชื่อมต่อ DB เป็นแบบนี้
const db = new Database('queue_system_v1.db', { verbose: console.log });
db.pragma('journal_mode = WAL'); // เพิ่มบรรทัดนี้เข้าไป!

// 2. ทดสอบดึงข้อมูลร้านค้า (Route ทดสอบ)
app.get('/api/stores', (req, res) => {
    try {
        const stores = db.prepare('SELECT * FROM stores').all();
        res.json({ success: true, data: stores });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 3. เริ่มรัน Server
const PORT = 3000;

const bcrypt = require('bcryptjs'); // ตัวช่วยเข้ารหัสรหัสผ่าน

// API สำหรับสมัครสมาชิก
app.post('/api/register', async (req, res) => {
    // เพิ่มการเช็คตรงนี้! ถ้าไม่มี req.body ให้รีบดักไว้ก่อน
    if (!req.body || !req.body.username || !req.body.password) {
        return res.status(400).json({ 
            success: false, 
            message: 'กรุณากรอก Username และ Password ให้ครบถ้วน' 
        });
    }

    
    const { username, password } = req.body;

    try {
        // 1. เช็คว่ามี Username นี้หรือยัง
        const userExists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
        if (userExists) {
            return res.status(400).json({ success: false, message: 'Username already taken' });
        }

        // 2. เข้ารหัส Password (Hashing) - มาตรฐานโลกคือ 10 rounds
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        // 3. สร้าง User ใหม่พร้อม UUID
        const userId = uuidv4();
        const stmt = db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)');
        stmt.run(userId, username, hashedPassword);

        res.json({ success: true, message: 'User registered successfully!' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API สำหรับ Login
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;

    try {
        // 1. หา User จากชื่อ
        const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
        if (!user) {
            return res.status(400).json({ success: false, message: 'Invalid Username or Password' });
        }

        // 2. ตรวจสอบรหัสผ่าน (เทียบรหัสที่พิมพ์มา กับตัวที่ Hash ใน DB)
        const isMatch = await bcrypt.compare(password, user.password_hash);
        if (!isMatch) {
            return res.status(400).json({ success: false, message: 'Invalid Username or Password' });
        }

        // 3. ส่งข้อมูลกลับ (ในระดับสูงกว่านี้เราจะใช้ JWT Token แต่ตอนนี้เอาแบบพื้นฐานก่อน)
        res.json({ 
            success: true, 
            message: 'Login successful!',
            user: { id: user.id, username: user.username, role: user.role }
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API สำหรับการจองคิว
app.post('/api/take-queue', async (req, res) => {
    const { username } = req.body; // รับชื่อ user มาหา ID
    const storeId = 'shop-001'; // สมมติว่าเป็นร้าน Barber ของเรา

    try {
        // 1. หา User ID จาก Username
        const user = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
        if (!user) return res.status(404).json({ success: false, message: 'ไม่พบผู้ใช้' });

        // 2. [SA Logic] เช็คว่าวันนี้ User นี้จองไปหรือยัง?
        const alreadyBooked = db.prepare(`
            SELECT id FROM queue_bookings 
            WHERE user_id = ? AND store_id = ? AND created_at = DATE('now')
        `).get(user.id, storeId);

        if (alreadyBooked) {
            return res.status(400).json({ success: false, message: 'คุณจองคิวของวันนี้ไปแล้ว' });
        }

        // 3. [Atomic Transaction] เริ่มการรันเลขคิว
        // ใช้ Transaction เพื่อล็อก Database ไม่ให้คนอื่นแทรกระหว่างคำนวณเลข
        const transaction = db.transaction(() => {
            // 3.1 อัปเดตเลขคิวล่าสุดในตาราง stores (เพิ่มขึ้น 1)
            db.prepare(`
                UPDATE stores 
                SET last_issued_number = last_issued_number + 1 
                WHERE id = ?
            `).run(storeId);

            // 3.2 ดึงเลขที่เพิ่งอัปเดตออกมา
            const store = db.prepare('SELECT last_issued_number FROM stores WHERE id = ?').get(storeId);
            const newQueueNumber = store.last_issued_number;

            // 3.3 บันทึกลงตารางการจอง
            const bookingId = uuidv4();
            db.prepare(`
                INSERT INTO queue_bookings (id, store_id, user_id, queue_number, status) 
                VALUES (?, ?, ?, ?, 'waiting')
            `).run(bookingId, storeId, user.id, newQueueNumber);

            return newQueueNumber;
        });

        const queueNo = transaction(); // รัน Transaction

        res.json({ success: true, queueNumber: queueNo });

    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการจองคิว' });
    }
});

// API สำหรับดึงสถานะคิวปัจจุบันของร้าน
app.get('/api/stores/:id/status', (req, res) => {
    const storeId = req.params.id;
    try {
        const store = db.prepare('SELECT current_queue_number, last_issued_number FROM stores WHERE id = ?').get(storeId);
        if (!store) return res.status(404).json({ success: false, message: 'ไม่พบร้านค้า' });
        
        res.json({ 
            success: true, 
            current: store.current_queue_number, 
            last: store.last_issued_number 
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API สำหรับพนักงานกดเรียกคิวถัดไป
app.post('/api/stores/:id/next-queue', (req, res) => {
    const storeId = req.params.id;
    try {
        // 1. ตรวจสอบก่อนว่ายังมีคิวรออยู่ไหม (คิวที่เรียกต้องไม่เกินคิวที่ออกตั๋ว)
        const store = db.prepare('SELECT current_queue_number, last_issued_number FROM stores WHERE id = ?').get(storeId);
        
        if (store.current_queue_number >= store.last_issued_number) {
            return res.status(400).json({ success: false, message: 'ไม่มีคิวรอแล้วครับ' });
        }

        // 2. อัปเดตคิวปัจจุบัน +1
        db.prepare('UPDATE stores SET current_queue_number = current_queue_number + 1 WHERE id = ?').run(storeId);
        
        res.json({ success: true, message: 'เรียกคิวถัดไปเรียบร้อย' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.listen(PORT, () => {
    console.log(`🚀 Senior Server is running at http://localhost:${PORT}`);
});