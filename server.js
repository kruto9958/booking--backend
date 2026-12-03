const express = require('express');
const cors = require('cors');
const { Op, Transaction } = require('sequelize');
const { sequelize, Resource, Booking } = require('./database');
const {
    parseEmails,
    buildCalendarFile,
    sendBookingNotification,
    sendBookingUpdateNotification,
    sendBookingCancellation,
    sendConflictNotification
} = require('./mailer');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = 3000;
const WORK_START_HOUR = 8;
const WORK_END_HOUR = 20;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESOURCE_FIELDS = ['name', 'type', 'description', 'responsiblePersonEmail'];
const BOOKING_FIELDS = ['ResourceId', 'title', 'bookedByEmail', 'participants', 'startTime', 'endTime'];

const FIELD_NAMES = {
    name: 'Название ресурса',
    type: 'Тип ресурса',
    responsiblePersonEmail: 'Email ответственного',
    title: 'Название мероприятия',
    bookedByEmail: 'Email организатора',
    startTime: 'Время начала',
    endTime: 'Время окончания',
    ResourceId: 'Ресурс'
};

function pick(source, fields) {
    return fields.reduce((result, field) => {
        if (source[field] !== undefined) result[field] = source[field];
        return result;
    }, {});
}

function parseDay(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
    if (!match) return null;
    const day = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    return Number.isNaN(day.getTime()) ? null : day;
}

function parseDateTime(value) {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

function addDays(date, days) {
    const result = new Date(date);
    result.setDate(result.getDate() + days);
    return result;
}

function translateValidationItem(item) {
    if (item.type === 'notNull Violation') {
        return `Не заполнено поле: ${FIELD_NAMES[item.path] || item.path}`;
    }
    return item.message;
}

function sendError(res, error) {
    if (error.name === 'SequelizeValidationError') {
        return res.status(400).json({ error: error.errors.map(translateValidationItem) });
    }
    console.error(error);
    return res.status(500).json({ error: 'Внутренняя ошибка сервера' });
}

function logMailError(error) {
    console.error('Ошибка отправки письма:', error.message);
}

function validateBookingInput(data) {
    if (!data.ResourceId) return 'Не указан ресурс (ResourceId)';
    if (!data.title) return 'Не указано название бронирования';
    if (!data.bookedByEmail || !EMAIL_REGEX.test(data.bookedByEmail)) return 'Некорректный email организатора';

    const start = parseDateTime(data.startTime);
    const end = parseDateTime(data.endTime);
    if (!start || !end) return 'Некорректная дата или время';
    if (start >= end) return 'Время окончания должно быть позже времени начала';

    const invalidEmail = parseEmails(data.participants).find((email) => !EMAIL_REGEX.test(email));
    if (invalidEmail) return `Некорректный email участника: ${invalidEmail}`;

    return null;
}

async function findConflict(resourceId, start, end, excludeId, transaction) {
    const where = {
        ResourceId: resourceId,
        startTime: { [Op.lt]: end },
        endTime: { [Op.gt]: start }
    };
    if (excludeId) where.id = { [Op.ne]: excludeId };
    return Booking.findOne({ where, transaction });
}

function conflictResponse(res, conflict) {
    return res.status(409).json({
        error: 'Конфликт бронирования. Ресурс уже занят в выбранное время.',
        conflictDetails: {
            bookingId: conflict.id,
            title: conflict.title,
            bookedBy: conflict.bookedByEmail,
            from: conflict.startTime,
            to: conflict.endTime
        }
    });
}

app.get('/api/resources', async (req, res) => {
    try {
        const resources = await Resource.findAll({ order: [['name', 'ASC']] });
        res.json(resources);
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/api/resources/:id', async (req, res) => {
    try {
        const resource = await Resource.findByPk(req.params.id);
        if (!resource) return res.status(404).json({ error: 'Ресурс не найден' });
        res.json(resource);
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/api/resources', async (req, res) => {
    try {
        const resource = await Resource.create(pick(req.body, RESOURCE_FIELDS));
        res.status(201).json(resource);
    } catch (error) {
        sendError(res, error);
    }
});

app.put('/api/resources/:id', async (req, res) => {
    try {
        const resource = await Resource.findByPk(req.params.id);
        if (!resource) return res.status(404).json({ error: 'Ресурс не найден' });

        await resource.update(pick(req.body, RESOURCE_FIELDS));
        res.json(resource);
    } catch (error) {
        sendError(res, error);
    }
});

app.delete('/api/resources/:id', async (req, res) => {
    try {
        const resource = await Resource.findByPk(req.params.id);
        if (!resource) return res.status(404).json({ error: 'Ресурс не найден' });

        await resource.destroy();
        res.json({ message: 'Ресурс и его бронирования удалены' });
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/api/resources/:id/availability', async (req, res) => {
    try {
        const resource = await Resource.findByPk(req.params.id);
        if (!resource) return res.status(404).json({ error: 'Ресурс не найден' });

        const day = parseDay(req.query.date);
        if (!day) return res.status(400).json({ error: 'Дата должна быть в формате YYYY-MM-DD' });

        const dayStart = new Date(day);
        dayStart.setHours(WORK_START_HOUR, 0, 0, 0);
        const dayEnd = new Date(day);
        dayEnd.setHours(WORK_END_HOUR, 0, 0, 0);

        const bookings = await Booking.findAll({
            where: {
                ResourceId: resource.id,
                startTime: { [Op.lt]: dayEnd },
                endTime: { [Op.gt]: dayStart }
            },
            order: [['startTime', 'ASC']]
        });

        const busy = bookings.map((item) => ({
            start: new Date(Math.max(item.startTime.getTime(), dayStart.getTime())),
            end: new Date(Math.min(item.endTime.getTime(), dayEnd.getTime())),
            title: item.title
        }));

        const free = [];
        let cursor = dayStart;
        busy.forEach((slot) => {
            if (slot.start > cursor) free.push({ start: cursor, end: slot.start });
            if (slot.end > cursor) cursor = slot.end;
        });
        if (cursor < dayEnd) free.push({ start: cursor, end: dayEnd });

        res.json({
            resourceId: resource.id,
            date: req.query.date,
            workingHours: { from: WORK_START_HOUR, to: WORK_END_HOUR },
            busy,
            free
        });
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/api/bookings', async (req, res) => {
    try {
        const { resourceId, date, from, to } = req.query;
        const where = {};

        if (resourceId) where.ResourceId = resourceId;

        if (date) {
            const day = parseDay(date);
            if (!day) return res.status(400).json({ error: 'Дата должна быть в формате YYYY-MM-DD' });
            where.startTime = { [Op.gte]: day, [Op.lt]: addDays(day, 1) };
        } else if (from || to) {
            const range = {};
            if (from) {
                const fromDate = parseDateTime(from);
                if (!fromDate) return res.status(400).json({ error: 'Некорректный параметр from' });
                range[Op.gte] = fromDate;
            }
            if (to) {
                const toDate = parseDateTime(to);
                if (!toDate) return res.status(400).json({ error: 'Некорректный параметр to' });
                range[Op.lt] = toDate;
            }
            where.startTime = range;
        }

        const bookings = await Booking.findAll({
            where,
            include: [{ model: Resource, attributes: ['id', 'name', 'type'] }],
            order: [['startTime', 'ASC']]
        });
        res.json(bookings);
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/api/bookings/:id', async (req, res) => {
    try {
        const booking = await Booking.findByPk(req.params.id, {
            include: [{ model: Resource, attributes: ['id', 'name', 'type'] }]
        });
        if (!booking) return res.status(404).json({ error: 'Бронирование не найдено' });
        res.json(booking);
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/api/bookings', async (req, res) => {
    try {
        const data = pick(req.body, BOOKING_FIELDS);

        const validationError = validateBookingInput(data);
        if (validationError) return res.status(400).json({ error: validationError });

        const resource = await Resource.findByPk(data.ResourceId);
        if (!resource) return res.status(404).json({ error: 'Ресурс не найден' });

        const start = parseDateTime(data.startTime);
        const end = parseDateTime(data.endTime);

        const result = await sequelize.transaction({ type: Transaction.TYPE.IMMEDIATE }, async (transaction) => {
            const conflict = await findConflict(resource.id, start, end, null, transaction);
            if (conflict) return { conflict };

            const booking = await Booking.create(
                { ...data, ResourceId: resource.id, startTime: start, endTime: end },
                { transaction }
            );
            return { booking };
        });

        if (result.conflict) {
            sendConflictNotification(
                resource,
                { title: data.title, bookedByEmail: data.bookedByEmail, startTime: start, endTime: end },
                result.conflict
            ).catch(logMailError);
            return conflictResponse(res, result.conflict);
        }

        sendBookingNotification(result.booking, resource).catch(logMailError);

        res.status(201).json({
            message: 'Бронирование успешно создано. Уведомления отправлены.',
            booking: result.booking
        });
    } catch (error) {
        sendError(res, error);
    }
});

app.put('/api/bookings/:id', async (req, res) => {
    try {
        const booking = await Booking.findByPk(req.params.id);
        if (!booking) return res.status(404).json({ error: 'Бронирование не найдено' });

        const merged = {
            ResourceId: req.body.ResourceId ?? booking.ResourceId,
            title: req.body.title ?? booking.title,
            bookedByEmail: req.body.bookedByEmail ?? booking.bookedByEmail,
            participants: req.body.participants ?? booking.participants,
            startTime: req.body.startTime ?? booking.startTime,
            endTime: req.body.endTime ?? booking.endTime
        };

        const validationError = validateBookingInput(merged);
        if (validationError) return res.status(400).json({ error: validationError });

        const resource = await Resource.findByPk(merged.ResourceId);
        if (!resource) return res.status(404).json({ error: 'Ресурс не найден' });

        const start = parseDateTime(merged.startTime);
        const end = parseDateTime(merged.endTime);

        const result = await sequelize.transaction({ type: Transaction.TYPE.IMMEDIATE }, async (transaction) => {
            const conflict = await findConflict(resource.id, start, end, booking.id, transaction);
            if (conflict) return { conflict };

            await booking.update(
                { ...merged, ResourceId: resource.id, startTime: start, endTime: end },
                { transaction }
            );
            return { booking };
        });

        if (result.conflict) return conflictResponse(res, result.conflict);

        sendBookingUpdateNotification(result.booking, resource).catch(logMailError);

        res.json(result.booking);
    } catch (error) {
        sendError(res, error);
    }
});

app.delete('/api/bookings/:id', async (req, res) => {
    try {
        const booking = await Booking.findByPk(req.params.id, {
            include: [{ model: Resource }]
        });
        if (!booking) return res.status(404).json({ error: 'Бронирование не найдено' });

        const resource = booking.Resource;
        await booking.destroy();

        if (resource) sendBookingCancellation(booking, resource).catch(logMailError);

        res.json({ message: 'Бронирование удалено. Участники уведомлены об отмене.' });
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/api/bookings/:id/ics', async (req, res) => {
    try {
        const booking = await Booking.findByPk(req.params.id, {
            include: [{ model: Resource }]
        });
        if (!booking) return res.status(404).json({ error: 'Бронирование не найдено' });

        const content = await buildCalendarFile([booking]);
        res.set('Content-Type', 'text/calendar; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="booking-${booking.id}.ics"`);
        res.send(content);
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/api/users/:email/calendar.ics', async (req, res) => {
    try {
        const email = req.params.email.trim().toLowerCase();

        const bookings = await Booking.findAll({
            include: [{ model: Resource }],
            order: [['startTime', 'ASC']]
        });

        const related = bookings.filter((booking) => {
            const participants = parseEmails(booking.participants).map((item) => item.toLowerCase());
            return booking.bookedByEmail.toLowerCase() === email
                || participants.includes(email)
                || booking.Resource.responsiblePersonEmail.toLowerCase() === email;
        });

        const content = await buildCalendarFile(related);
        res.set('Content-Type', 'text/calendar; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="calendar-${email}.ics"`);
        res.send(content);
    } catch (error) {
        sendError(res, error);
    }
});

app.use((req, res) => {
    res.status(404).json({ error: 'Маршрут не найден' });
});

app.use((error, req, res, next) => {
    if (error.type === 'entity.parse.failed') {
        return res.status(400).json({ error: 'Некорректный формат JSON в запросе' });
    }
    sendError(res, error);
});

sequelize.sync()
    .then(() => {
        console.log('База данных подключена и синхронизирована.');
        app.listen(PORT, () => {
            console.log(`Сервер запущен на http://localhost:${PORT}`);
        });
    })
    .catch((error) => {
        console.error('Ошибка запуска сервера:', error);
    });