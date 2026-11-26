const nodemailer = require('nodemailer');
const ics = require('ics');

let transporterPromise = null;

function getTransporter() {
    if (!transporterPromise) {
        transporterPromise = nodemailer.createTestAccount()
            .then((account) => nodemailer.createTransport({
                host: 'smtp.ethereal.email',
                port: 587,
                secure: false,
                auth: {
                    user: account.user,
                    pass: account.pass
                }
            }))
            .catch((error) => {
                transporterPromise = null;
                throw error;
            });
    }
    return transporterPromise;
}

function parseEmails(source) {
    if (!source) return [];
    return [...new Set(String(source).split(',').map((item) => item.trim()).filter(Boolean))];
}

function formatDate(value) {
    return new Date(value).toLocaleString('ru-RU');
}

function toIcsArray(value) {
    const date = new Date(value);
    return [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()];
}

function getSequence() {
    return Math.floor(Date.now() / 1000);
}

function getRecipients(booking, resource) {
    return [...new Set([
        booking.bookedByEmail,
        resource.responsiblePersonEmail,
        ...parseEmails(booking.participants)
    ])];
}

function buildEventAttributes(booking, resource, options = {}) {
    const attendeeEmails = [...new Set([...parseEmails(booking.participants), resource.responsiblePersonEmail])]
        .filter((email) => email !== booking.bookedByEmail);

    return {
        uid: `booking-${booking.id}@booking-service`,
        sequence: options.sequence ?? 0,
        title: `${resource.name}: ${booking.title}`,
        description: `Организатор: ${booking.bookedByEmail}`,
        location: resource.name,
        start: toIcsArray(booking.startTime),
        startInputType: 'local',
        startOutputType: 'utc',
        end: toIcsArray(booking.endTime),
        endInputType: 'local',
        endOutputType: 'utc',
        status: options.cancelled ? 'CANCELLED' : 'CONFIRMED',
        busyStatus: 'BUSY',
        organizer: { email: booking.bookedByEmail },
        attendees: attendeeEmails.map((email) => ({
            email,
            rsvp: true,
            role: 'REQ-PARTICIPANT',
            partstat: 'NEEDS-ACTION'
        }))
    };
}

function createIcsEvent(attributes) {
    return new Promise((resolve, reject) => {
        ics.createEvent(attributes, (error, value) => (error ? reject(error) : resolve(value)));
    });
}

function buildCalendarFile(bookings) {
    if (bookings.length === 0) {
        return Promise.resolve('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Booking Service//RU\r\nEND:VCALENDAR\r\n');
    }

    const events = bookings.map((booking) => buildEventAttributes(booking, booking.Resource));

    return new Promise((resolve, reject) => {
        ics.createEvents(events, (error, value) => (error ? reject(error) : resolve(value)));
    });
}

async function sendMail({ to, subject, text, icsContent, icsMethod = 'REQUEST' }) {
    const transporter = await getTransporter();

    const info = await transporter.sendMail({
        from: '"Система бронирования" <no-reply@company.com>',
        to: to.join(', '),
        subject,
        text,
        icalEvent: icsContent
            ? { filename: 'invitation.ics', method: icsMethod, content: icsContent }
            : undefined
    });

    console.log(`Письмо отправлено. Получатели: ${to.join(', ')}`);
    console.log(`Ссылка на письмо: ${nodemailer.getTestMessageUrl(info)}`);
    return info;
}

async function sendBookingNotification(booking, resource) {
    const icsContent = await createIcsEvent(buildEventAttributes(booking, resource));

    return sendMail({
        to: getRecipients(booking, resource),
        subject: `Новое бронирование: ${resource.name}`,
        text: `Ресурс "${resource.name}" забронирован.\nМероприятие: ${booking.title}\nНачало: ${formatDate(booking.startTime)}\nОкончание: ${formatDate(booking.endTime)}\n\nФайл календаря (invitation.ics) прикреплен к письму.`,
        icsContent
    });
}

async function sendBookingUpdateNotification(booking, resource) {
    const icsContent = await createIcsEvent(
        buildEventAttributes(booking, resource, { sequence: getSequence() })
    );

    return sendMail({
        to: getRecipients(booking, resource),
        subject: `Изменение бронирования: ${resource.name}`,
        text: `Бронирование ресурса "${resource.name}" изменено.\nМероприятие: ${booking.title}\nНачало: ${formatDate(booking.startTime)}\nОкончание: ${formatDate(booking.endTime)}\n\nОбновленный файл календаря (invitation.ics) прикреплен к письму. Он заменит предыдущую запись в календаре.`,
        icsContent
    });
}

async function sendBookingCancellation(booking, resource) {
    const icsContent = await createIcsEvent(
        buildEventAttributes(booking, resource, { sequence: getSequence(), cancelled: true })
    );

    return sendMail({
        to: getRecipients(booking, resource),
        subject: `Бронирование отменено: ${resource.name}`,
        text: `Бронирование ресурса "${resource.name}" отменено.\nМероприятие: ${booking.title}\nНачало: ${formatDate(booking.startTime)}\nОкончание: ${formatDate(booking.endTime)}\n\nФайл календаря (invitation.ics) с пометкой отмены прикреплен к письму. Событие будет удалено из календаря.`,
        icsContent,
        icsMethod: 'CANCEL'
    });
}

function sendConflictNotification(resource, requested, conflict) {
    return sendMail({
        to: [requested.bookedByEmail],
        subject: `Бронирование отклонено: ${resource.name}`,
        text: `Ресурс "${resource.name}" на выбранное время уже занят.\n\nВаша заявка: "${requested.title}", ${formatDate(requested.startTime)} - ${formatDate(requested.endTime)}\n\nЗанятое время: "${conflict.title}", ${formatDate(conflict.startTime)} - ${formatDate(conflict.endTime)}, организатор: ${conflict.bookedByEmail}.\n\nПожалуйста, выберите другое время.`
    });
}

module.exports = {
    parseEmails,
    buildCalendarFile,
    sendBookingNotification,
    sendBookingUpdateNotification,
    sendBookingCancellation,
    sendConflictNotification
};