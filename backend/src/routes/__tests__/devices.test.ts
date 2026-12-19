import express from 'express';
import request from 'supertest';
import devicesRouter from '../devices';

jest.mock('../../middleware/auth', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = { id: req.headers['x-test-user'] || 'user-1' };
    next();
  },
}));

jest.mock('../../db', () => {
  const devices: any[] = [];
  return {
    __devices: devices,
    db: {
      device: {
        create: jest.fn(async ({ data }: any) => {
          const record = { id: `dev-${devices.length + 1}`, ...data };
          devices.push(record);
          return record;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          devices.filter((d) => d.userId === where.userId)
        ),
        findUnique: jest.fn(async ({ where }: any) =>
          devices.find((d) => d.id === where.id) || null
        ),
        delete: jest.fn(async ({ where }: any) => {
          const idx = devices.findIndex((d) => d.id === where.id);
          if (idx === -1) throw new Error('not found');
          return devices.splice(idx, 1)[0];
        }),
      },
    },
  };
});

const app = express();
app.use(express.json());
app.use('/devices', devicesRouter);

const dbMock = require('../../db');

beforeEach(() => {
  dbMock.__devices.length = 0;
  jest.clearAllMocks();
});

describe('devices routes', () => {
  it('registers a device for the authenticated user', async () => {
    const res = await request(app)
      .post('/devices')
      .set('x-test-user', 'user-1')
      .send({ token: 'push-token-1', platform: 'ios' });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      userId: 'user-1',
      token: 'push-token-1',
      platform: 'ios',
    });
  });

  it('lists only the authenticated user devices', async () => {
    await request(app)
      .post('/devices')
      .set('x-test-user', 'user-1')
      .send({ token: 'push-token-1', platform: 'ios' });
    await request(app)
      .post('/devices')
      .set('x-test-user', 'user-2')
      .send({ token: 'push-token-2', platform: 'android' });

    const res = await request(app)
      .get('/devices')
      .set('x-test-user', 'user-1');

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].token).toBe('push-token-1');
  });

  it('deletes a device owned by the authenticated user', async () => {
    const created = await request(app)
      .post('/devices')
      .set('x-test-user', 'user-1')
      .send({ token: 'push-token-1', platform: 'ios' });

    const res = await request(app)
      .delete(`/devices/${created.body.id}`)
      .set('x-test-user', 'user-1');

    expect(res.status).toBe(204);
    expect(dbMock.__devices).toHaveLength(0);
  });

  it('cannot delete another user device', async () => {
    const created = await request(app)
      .post('/devices')
      .set('x-test-user', 'user-1')
      .send({ token: 'push-token-1', platform: 'ios' });

    const res = await request(app)
      .delete(`/devices/${created.body.id}`)
      .set('x-test-user', 'user-2');

    expect(res.status).toBe(403);
    expect(dbMock.__devices).toHaveLength(1);
  });
});
