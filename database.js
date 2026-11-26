const { Sequelize, DataTypes } = require('sequelize');

const RESOURCE_TYPES = ['Помещение', 'Оборудование', 'Сотрудник'];

const sequelize = new Sequelize({
    dialect: 'sqlite',
    storage: './database.sqlite',
    logging: false
});

const Resource = sequelize.define('Resource', {
    name: {
        type: DataTypes.STRING,
        allowNull: false,
        validate: {
            notEmpty: { msg: 'Название ресурса не может быть пустым' }
        }
    },
    type: {
        type: DataTypes.STRING,
        allowNull: false,
        validate: {
            isIn: {
                args: [RESOURCE_TYPES],
                msg: `Тип ресурса должен быть одним из: ${RESOURCE_TYPES.join(', ')}`
            }
        }
    },
    description: {
        type: DataTypes.TEXT
    },
    responsiblePersonEmail: {
        type: DataTypes.STRING,
        allowNull: false,
        validate: {
            isEmail: { msg: 'Некорректный email ответственного лица' }
        }
    }
});

const Booking = sequelize.define('Booking', {
    title: {
        type: DataTypes.STRING,
        allowNull: false,
        validate: {
            notEmpty: { msg: 'Название бронирования не может быть пустым' }
        }
    },
    bookedByEmail: {
        type: DataTypes.STRING,
        allowNull: false,
        validate: {
            isEmail: { msg: 'Некорректный email организатора' }
        }
    },
    participants: {
        type: DataTypes.STRING,
        allowNull: true
    },
    startTime: {
        type: DataTypes.DATE,
        allowNull: false
    },
    endTime: {
        type: DataTypes.DATE,
        allowNull: false
    }
});

Resource.hasMany(Booking, { foreignKey: 'ResourceId', onDelete: 'CASCADE' });
Booking.belongsTo(Resource, { foreignKey: 'ResourceId' });

module.exports = { sequelize, Resource, Booking };