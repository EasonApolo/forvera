import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Injectable,
  Logger,
  Module,
  OnModuleDestroy,
  OnModuleInit,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { Document, Model, Schema, isValidObjectId } from 'mongoose';
import * as webpush from 'web-push';
import { Request } from 'express';
import { Public } from '../guards/jwt-auth.guard';

const ARRIVED_CONFIG_MODEL = 'ArrivedConfig';
const ARRIVED_SUB_MODEL = 'ArrivedSubscription';
const ARRIVED_MSG_MODEL = 'ArrivedMessage';
const NOTIFY_FLOW_MODEL = 'NotifyFlow';
const DEFAULT_VAPID_SUBJECT = 'mailto:noreply@eason-s.life';

interface ArrivedConfigDoc extends Document {
  key: string;
  publicKey?: string;
  privateKey?: string;
  progress?: number;
  driverProgress?: number;
  passengerProgress?: number;
  lastNotifyAt?: Date | null;
  lastTitle?: string;
  lastBody?: string;
  notifyCount?: number;
  updatedAt?: Date;
}

const ArrivedConfigSchema = new Schema<ArrivedConfigDoc>(
  {
    key: { type: String, required: true, unique: true },
    publicKey: { type: String },
    privateKey: { type: String },
    progress: { type: Number, default: 0 },
    driverProgress: { type: Number, default: 0 },
    passengerProgress: { type: Number, default: 0 },
    lastNotifyAt: { type: Date, default: null },
    lastTitle: { type: String, default: '' },
    lastBody: { type: String, default: '' },
    notifyCount: { type: Number, default: 0 },
  },
  {
    collection: 'arrivedconfig',
    timestamps: true,
  },
);

interface ArrivedSubscriptionDoc extends Document {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  deviceId?: string;
  userAgent?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

const ArrivedSubscriptionSchema = new Schema<ArrivedSubscriptionDoc>(
  {
    endpoint: { type: String, required: true, unique: true },
    keys: {
      p256dh: { type: String, required: true },
      auth: { type: String, required: true },
    },
    deviceId: { type: String, default: '' },
    userAgent: { type: String, default: '' },
  },
  {
    collection: 'arrivedsubscriptions',
    timestamps: true,
  },
);

interface ArrivedMessageDoc extends Document {
  senderId: string;
  title: string;
  body: string;
  stepIndex?: number | null;
  readBy: string[];
  createdAt?: Date;
  updatedAt?: Date;
}

const ArrivedMessageSchema = new Schema<ArrivedMessageDoc>(
  {
    senderId: { type: String, required: true },
    title: { type: String, required: true },
    body: { type: String, default: '' },
    stepIndex: { type: Number, default: null },
    readBy: { type: [String], default: [] },
  },
  {
    collection: 'arrivedmessages',
    timestamps: true,
  },
);

export interface NotifyFlowMessage {
  title: string;
  body: string;
  color?: string;
  role?: 'driver' | 'passenger';
  offsetMin?: number;
  tag?: string;
}

interface NotifyFlowDoc extends Document {
  name: string;
  isDefault?: boolean;
  messages: NotifyFlowMessage[];
  createdAt?: Date;
  updatedAt?: Date;
}

const NotifyFlowSchema = new Schema<NotifyFlowDoc>(
  {
    name: { type: String, required: true },
    isDefault: { type: Boolean, default: false },
    messages: {
      type: [
        {
          _id: false,
          title: { type: String, required: true },
          body: { type: String, default: '' },
          color: { type: String, default: '' },
          role: { type: String, enum: ['driver', 'passenger'], default: 'driver' },
          offsetMin: { type: Number, default: 0 },
          tag: { type: String, default: '' },
        },
      ],
      default: [],
    },
  },
  {
    collection: 'notifyflows',
    timestamps: true,
  },
);

function formatHHMM(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function resolveTimeTokens(text: string, baseDate: Date): string {
  if (!text) return '';
  let result = text;

  // {now} / {时间}
  result = result.replace(/\{(?:now|时间)\}/gi, () => formatHHMM(baseDate));

  // {+20m} / {+1h} / {+1h30m} / {+20分钟} / {+2小时}
  result = result.replace(
    /\{\+\s*(?:(\d+)\s*(?:h|小时))?\s*(?:(\d+)\s*(?:m|min|分钟|分))?\s*\}/gi,
    (match, hStr, mStr) => {
      const h = Number(hStr || 0);
      const m = Number(mStr || 0);
      if (!h && !m) return match;
      const target = new Date(baseDate.getTime() + (h * 60 + m) * 60_000);
      return formatHHMM(target);
    },
  );

  // 中文相对时间：如 "20分钟后" / "2小时后"
  result = result.replace(/(\d+)\s*(?:小时|h)\s*后/gi, (_m, hStr) => {
    const target = new Date(baseDate.getTime() + Number(hStr) * 3_600_000);
    return formatHHMM(target);
  });
  result = result.replace(/(\d+)\s*(?:分钟|分|min|m)\s*后/gi, (_m, mStr) => {
    const target = new Date(baseDate.getTime() + Number(mStr) * 60_000);
    return formatHHMM(target);
  });

  // 中文绝对时间："x点xx" / "x点半"（例如 9点30 -> 09:30, 8点半 -> 08:30, 14点5 -> 14:05；单独 "8点" 不转换）
  result = result.replace(
    /(\d{1,2})\s*点\s*(半|(\d{1,2})\s*分?)/g,
    (match, hStr, suffix, mStr) => {
      const hour = Number(hStr);
      if (hour < 0 || hour > 23) return match;
      let minute = 0;
      if (suffix === '半') {
        minute = 30;
      } else if (mStr !== undefined) {
        minute = Number(mStr);
        if (minute < 0 || minute > 59) return match;
      }
      return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    },
  );

  return result;
}

interface SubscribeDto {
  endpoint?: string;
  deviceId?: string;
  keys?: {
    p256dh?: string;
    auth?: string;
  };
}

interface UnsubscribeDto {
  endpoint?: string;
  deviceId?: string;
}

interface SendMessageDto {
  senderId?: string;
  title?: string;
  body?: string;
  stepIndex?: number | null;
  role?: 'driver' | 'passenger';
  roleStepIndex?: number | null;
}

interface MarkReadDto {
  readerId?: string;
}

interface SaveOptionsDto {
  messages?: Array<{
    title?: string;
    body?: string;
    role?: 'driver' | 'passenger';
    offsetMin?: number;
    tag?: string;
  }>;
}

interface SaveFlowDto {
  _id?: string;
  name?: string;
  isDefault?: boolean;
  messages?: Array<{ title?: string; body?: string; color?: string }>;
}

interface DeleteFlowDto {
  id?: string;
}

interface SetDefaultFlowDto {
  id?: string;
}

interface NotifyDto {
  title?: string;
  body?: string;
  url?: string;
}

@Injectable()
export class ArrivedService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ArrivedService.name);
  private vapidPublicKey = '';
  private vapidReady = false;
  private dailyResetTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    @InjectModel(ARRIVED_CONFIG_MODEL)
    private readonly configModel: Model<ArrivedConfigDoc>,
    @InjectModel(ARRIVED_SUB_MODEL)
    private readonly subModel: Model<ArrivedSubscriptionDoc>,
    @InjectModel(ARRIVED_MSG_MODEL)
    private readonly msgModel: Model<ArrivedMessageDoc>,
    @InjectModel(NOTIFY_FLOW_MODEL)
    private readonly flowModel: Model<NotifyFlowDoc>,
  ) {}

  async onModuleInit() {
    await this.ensureVapidKeys();
    await this.ensureDefaultFlow();
    this.scheduleNextDailyReset();
  }

  onModuleDestroy() {
    if (this.dailyResetTimer) {
      clearTimeout(this.dailyResetTimer);
      this.dailyResetTimer = null;
    }
  }

  /** 每天凌晨 04:00 自动重置进度 */
  private scheduleNextDailyReset() {
    if (this.dailyResetTimer) {
      clearTimeout(this.dailyResetTimer);
      this.dailyResetTimer = null;
    }
    const now = new Date();
    const next = new Date(now);
    next.setHours(4, 0, 0, 0);
    if (next.getTime() <= now.getTime()) {
      next.setDate(next.getDate() + 1);
    }
    const delayMs = Math.max(1000, next.getTime() - now.getTime());
    this.dailyResetTimer = setTimeout(() => {
      void this.resetProgress()
        .then(() => this.logger.log('Daily 04:00 progress reset completed'))
        .catch((err) => this.logger.error('Daily 04:00 progress reset failed', err))
        .finally(() => this.scheduleNextDailyReset());
    }, delayMs);
    this.dailyResetTimer.unref?.();
  }

  private async ensureVapidKeys() {
    if (this.vapidReady && this.vapidPublicKey) return;

    const envPub = `${process.env.VAPID_PUBLIC_KEY || ''}`.trim();
    const envPriv = `${process.env.VAPID_PRIVATE_KEY || ''}`.trim();
    const subject = `${process.env.VAPID_SUBJECT || DEFAULT_VAPID_SUBJECT}`.trim();

    if (envPub && envPriv) {
      webpush.setVapidDetails(subject, envPub, envPriv);
      this.vapidPublicKey = envPub;
      this.vapidReady = true;
      return;
    }

    let doc = await this.configModel.findOne({ key: 'vapid' }).lean();
    if (!doc?.publicKey || !doc?.privateKey) {
      const keys = webpush.generateVAPIDKeys();
      doc = await this.configModel
        .findOneAndUpdate(
          { key: 'vapid' },
          {
            $setOnInsert: {
              key: 'vapid',
              publicKey: keys.publicKey,
              privateKey: keys.privateKey,
            },
          },
          { upsert: true, new: true },
        )
        .lean();
      this.logger.log('Generated and persisted VAPID keys for Web Push');
    }

    webpush.setVapidDetails(subject, doc.publicKey!, doc.privateKey!);
    this.vapidPublicKey = doc.publicKey!;
    this.vapidReady = true;
  }

  private async ensureDefaultFlow(): Promise<NotifyFlowDoc> {
    const existing =
      (await this.flowModel.findOne({ isDefault: true }).lean()) ||
      (await this.flowModel.findOne({}).sort({ updatedAt: -1, createdAt: -1 }).lean());
    if (existing) return existing as NotifyFlowDoc;
    const created = await this.flowModel.create({
      name: '滴滴打车',
      isDefault: true,
      messages: [
        { title: '🚗 出发了', body: '预计 20分钟后 到' },
        { title: '🚗 快到了', body: '再过 5分钟后 到达' },
        { title: '📍 已到达', body: '我在门口等你啦' },
      ],
    });
    return created as NotifyFlowDoc;
  }

  async getState(deviceId = '') {
    await this.ensureVapidKeys();
    const flow = await this.ensureDefaultFlow();
    const [subs, state, recentMessages] = await Promise.all([
      this.subModel.find({}).sort({ updatedAt: -1 }).lean(),
      this.configModel.findOne({ key: 'state' }).lean(),
      this.msgModel.find({}).sort({ createdAt: -1 }).limit(80).lean(),
    ]);

    const normalizedDeviceId = `${deviceId || ''}`.trim();
    const isSubscribedByMe = Boolean(
      normalizedDeviceId && subs.some((s) => s.deviceId && s.deviceId === normalizedDeviceId),
    );
    const isOtherSubscribed = subs.some(
      (s) => !normalizedDeviceId || !s.deviceId || s.deviceId !== normalizedDeviceId,
    );
    const subscriberCount = subs.length;

    const options = Array.isArray(flow.messages)
      ? flow.messages
          .map((m, idx) => ({
            title: m.title,
            body: m.body || '',
            role: m.role === 'passenger' ? 'passenger' : 'driver',
            offsetMin:
              typeof m.offsetMin === 'number' && Number.isFinite(m.offsetMin)
                ? Math.max(0, Math.min(120, Math.round(m.offsetMin)))
                : idx * 10,
            tag: `${m.tag || ''}`.trim(),
          }))
          .sort((a, b) => a.offsetMin - b.offsetMin)
      : [];

    return {
      publicKey: this.vapidPublicKey,
      hasSubscriber: subscriberCount > 0,
      subscriberCount,
      isSubscribedByMe,
      isOtherSubscribed,
      progress: Number(state?.progress || 0),
      driverProgress: Number(state?.driverProgress || 0),
      passengerProgress: Number(state?.passengerProgress || 0),
      options,
      messages: recentMessages
        .reverse()
        .map((m) => ({
          _id: String(m._id),
          senderId: m.senderId,
          title: m.title,
          body: m.body || '',
          stepIndex: typeof m.stepIndex === 'number' ? m.stepIndex : null,
          readBy: Array.isArray(m.readBy) ? m.readBy : [],
          createdAt: m.createdAt ? new Date(m.createdAt).toISOString() : new Date().toISOString(),
        })),
      lastNotifyAt: state?.lastNotifyAt ? new Date(state.lastNotifyAt).toISOString() : null,
      lastTitle: state?.lastTitle || '',
      lastBody: state?.lastBody || '',
      notifyCount: state?.notifyCount || 0,
    };
  }

  async getStatus() {
    return this.getState('');
  }

  async saveOptions(dto: SaveOptionsDto) {
    const flow = await this.ensureDefaultFlow();
    const messages = Array.isArray(dto?.messages)
      ? dto.messages
          .map((m, idx) => ({
            title: `${m?.title || ''}`.trim(),
            body: `${m?.body || ''}`.trim(),
            role: (m?.role === 'passenger' ? 'passenger' : 'driver') as 'driver' | 'passenger',
            offsetMin:
              typeof m?.offsetMin === 'number' && Number.isFinite(m.offsetMin)
                ? Math.max(0, Math.min(120, Math.round(m.offsetMin)))
                : idx * 10,
            tag: `${m?.tag || ''}`.trim(),
          }))
          .filter((m) => m.title.length > 0)
          .sort((a, b) => a.offsetMin - b.offsetMin)
      : [];
    if (!messages.length) {
      throw new BadRequestException('至少需要一条带标题的消息');
    }

    await this.flowModel.updateOne(
      { _id: flow._id },
      { $set: { messages, isDefault: true } },
    );

    return { success: true, options: messages };
  }

  async resetProgress() {
    await Promise.all([
      this.configModel.findOneAndUpdate(
        { key: 'state' },
        { $set: { progress: 0, driverProgress: 0, passengerProgress: 0 } },
        { upsert: true, new: true },
      ),
      this.msgModel.deleteMany({}),
    ]);
    return { success: true, progress: 0, driverProgress: 0, passengerProgress: 0, messages: [] };
  }

  async markRead(dto: MarkReadDto) {
    const readerId = `${dto?.readerId || ''}`.trim();
    if (!readerId) return { success: true, modified: 0 };
    const result = await this.msgModel.updateMany(
      { senderId: { $ne: readerId }, readBy: { $ne: readerId } },
      { $addToSet: { readBy: readerId } },
    );
    return { success: true, modified: result.modifiedCount || 0 };
  }

  /** 支持多设备同时订阅（司机与乘客各自订阅，不互相顶掉） */
  async subscribe(dto: SubscribeDto, userAgent = '') {
    await this.ensureVapidKeys();
    const endpoint = `${dto?.endpoint || ''}`.trim();
    const p256dh = `${dto?.keys?.p256dh || ''}`.trim();
    const auth = `${dto?.keys?.auth || ''}`.trim();
    const deviceId = `${dto?.deviceId || ''}`.trim();
    if (!endpoint || !p256dh || !auth) {
      throw new BadRequestException('Invalid push subscription');
    }

    await this.subModel.findOneAndUpdate(
      { endpoint },
      {
        $set: {
          endpoint,
          keys: { p256dh, auth },
          deviceId,
          userAgent: `${userAgent || ''}`.slice(0, 300),
        },
      },
      { upsert: true, new: true },
    );

    // 最多保留 2 台订阅设备（司机与乘客各 1 台）；超出时按 updatedAt 淘汰最旧的一条
    const allSubs = await this.subModel.find({}).sort({ updatedAt: -1 }).lean();
    if (allSubs.length > 2) {
      const toRemove = allSubs.slice(2).map((s) => s._id);
      await this.subModel.deleteMany({ _id: { $in: toRemove } });
    }

    const count = await this.subModel.countDocuments();
    return { success: true, subscriberCount: count, hasSubscriber: count > 0, isSubscribedByMe: true };
  }

  async unsubscribe(dto: UnsubscribeDto) {
    const endpoint = `${dto?.endpoint || ''}`.trim();
    const deviceId = `${dto?.deviceId || ''}`.trim();
    if (endpoint) {
      await this.subModel.deleteMany({ endpoint });
    } else if (deviceId) {
      await this.subModel.deleteMany({ deviceId });
    } else {
      await this.subModel.deleteMany({});
    }
    const count = await this.subModel.countDocuments();
    return { success: true, subscriberCount: count, hasSubscriber: count > 0, isSubscribedByMe: false };
  }

  async sendMessage(dto: SendMessageDto) {
    await this.ensureVapidKeys();
    const now = new Date();
    const senderId = `${dto?.senderId || ''}`.trim() || 'anonymous';
    const rawTitle = `${dto?.title || ''}`.trim();
    if (!rawTitle) {
      throw new BadRequestException('消息标题不能为空');
    }
    const title = resolveTimeTokens(rawTitle, now);
    const body = resolveTimeTokens(`${dto?.body || ''}`.trim(), now);
    const stepIndex =
      typeof dto?.stepIndex === 'number' && Number.isFinite(dto.stepIndex) && dto.stepIndex >= 0
        ? Math.floor(dto.stepIndex)
        : null;

    const msgDoc = await this.msgModel.create({
      senderId,
      title,
      body,
      stepIndex,
      readBy: [senderId],
    });

    const currentState = await this.configModel.findOne({ key: 'state' }).lean();
    const prevDriver = Number(currentState?.driverProgress || 0);
    const prevPassenger = Number(currentState?.passengerProgress || 0);
    const roleStepIdx =
      typeof dto?.roleStepIndex === 'number' && Number.isFinite(dto.roleStepIndex) && dto.roleStepIndex >= 0
        ? Math.floor(dto.roleStepIndex)
        : null;

    let nextDriver = prevDriver;
    let nextPassenger = prevPassenger;
    if (dto?.role === 'driver' && roleStepIdx !== null) {
      nextDriver = Math.max(prevDriver, roleStepIdx + 1);
    } else if (dto?.role === 'passenger' && roleStepIdx !== null) {
      nextPassenger = Math.max(prevPassenger, roleStepIdx + 1);
    }

    const state = await this.configModel
      .findOneAndUpdate(
        { key: 'state' },
        {
          $set: {
            lastNotifyAt: now,
            lastTitle: title,
            lastBody: body,
            driverProgress: nextDriver,
            passengerProgress: nextPassenger,
          },
          $inc: { notifyCount: 1 },
        },
        { upsert: true, new: true },
      )
      .lean();

    // 推送给除发送者自己以外的所有已订阅设备
    const subs = await this.subModel.find({}).lean();
    const targets = subs.filter((s) => !s.deviceId || s.deviceId !== senderId);
    let pushed = 0;
    let failed = 0;

    if (targets.length) {
      const payload = JSON.stringify({
        title,
        body: body || `发送时间 ${formatHHMM(now)}`,
        url: '/arrived',
        tag: 'didi-chat-notify',
        timestamp: now.getTime(),
      });
      await Promise.all(
        targets.map(async (sub) => {
          try {
            await webpush.sendNotification(
              {
                endpoint: sub.endpoint,
                keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
              },
              payload,
            );
            pushed += 1;
          } catch (err: any) {
            const statusCode = err?.statusCode;
            if (statusCode === 404 || statusCode === 410) {
              await this.subModel.deleteMany({ endpoint: sub.endpoint });
            } else {
              failed += 1;
              this.logger.warn(`Web Push failed (${statusCode || 'unknown'}): ${err?.message || err}`);
            }
          }
        }),
      );
    }

    return {
      success: true,
      pushed,
      failed,
      driverProgress: state?.driverProgress ?? nextDriver,
      passengerProgress: state?.passengerProgress ?? nextPassenger,
      message: {
        _id: String(msgDoc._id),
        senderId: msgDoc.senderId,
        title: msgDoc.title,
        body: msgDoc.body || '',
        stepIndex: msgDoc.stepIndex,
        readBy: msgDoc.readBy,
        createdAt: msgDoc.createdAt ? new Date(msgDoc.createdAt).toISOString() : now.toISOString(),
      },
    };
  }

  // 兼容旧接口
  async listFlows() {
    const items = await this.flowModel
      .find({})
      .sort({ isDefault: -1, updatedAt: -1, createdAt: -1 })
      .lean();
    return {
      success: true,
      items: items.map((item) => ({
        _id: String(item._id),
        name: item.name,
        isDefault: Boolean(item.isDefault),
        messages: item.messages || [],
      })),
    };
  }

  async saveFlow(dto: SaveFlowDto) {
    return this.saveOptions({ messages: dto?.messages });
  }

  async deleteFlow(dto: DeleteFlowDto) {
    const id = `${dto?.id || ''}`.trim();
    if (!id || !isValidObjectId(id)) {
      throw new BadRequestException('Invalid flow id');
    }
    await this.flowModel.deleteOne({ _id: id });
    return { success: true };
  }

  async setDefaultFlow(dto: SetDefaultFlowDto) {
    const id = `${dto?.id || ''}`.trim();
    if (!id || !isValidObjectId(id)) {
      throw new BadRequestException('Invalid flow id');
    }
    await this.flowModel.updateMany({}, { $set: { isDefault: false } });
    await this.flowModel.updateOne({ _id: id }, { $set: { isDefault: true } });
    return { success: true };
  }

  async notifyAll(dto?: NotifyDto) {
    return this.sendMessage({
      senderId: 'api',
      title: dto?.title || '🚗 快到了！',
      body: dto?.body || '',
    });
  }
}

@Controller('api/arrived')
class ArrivedController {
  constructor(private readonly arrivedService: ArrivedService) {}

  @Public()
  @Get('state')
  async getState(@Query('deviceId') deviceId: string) {
    return this.arrivedService.getState(deviceId || '');
  }

  @Public()
  @Get('vapid-public-key')
  async getVapidPublicKey() {
    return this.arrivedService.getStatus();
  }

  @Public()
  @Get('status')
  async getStatus() {
    return this.arrivedService.getStatus();
  }

  @Public()
  @Post('subscribe')
  async subscribe(@Body() dto: SubscribeDto, @Req() req: Request) {
    return this.arrivedService.subscribe(dto, String(req.headers['user-agent'] || ''));
  }

  @Public()
  @Post('unsubscribe')
  async unsubscribe(@Body() dto: UnsubscribeDto) {
    return this.arrivedService.unsubscribe(dto);
  }

  @Public()
  @Post('send')
  async send(@Body() dto: SendMessageDto) {
    return this.arrivedService.sendMessage(dto);
  }

  @Public()
  @Post('messages/read')
  async markRead(@Body() dto: MarkReadDto) {
    return this.arrivedService.markRead(dto);
  }

  @Public()
  @Post('options')
  async saveOptions(@Body() dto: SaveOptionsDto) {
    return this.arrivedService.saveOptions(dto);
  }

  @Public()
  @Post('progress/reset')
  async resetProgress() {
    return this.arrivedService.resetProgress();
  }

  @Public()
  @Get('flows')
  async listFlows() {
    return this.arrivedService.listFlows();
  }

  @Public()
  @Post('flows')
  async saveFlow(@Body() dto: SaveFlowDto) {
    return this.arrivedService.saveFlow(dto);
  }

  @Public()
  @Post('flows/delete')
  async deleteFlow(@Body() dto: DeleteFlowDto) {
    return this.arrivedService.deleteFlow(dto);
  }

  @Public()
  @Post('flows/default')
  async setDefaultFlow(@Body() dto: SetDefaultFlowDto) {
    return this.arrivedService.setDefaultFlow(dto);
  }

  @Public()
  @Post('notify')
  async notify(@Body() dto: NotifyDto) {
    return this.arrivedService.notifyAll(dto);
  }
}

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ARRIVED_CONFIG_MODEL, schema: ArrivedConfigSchema },
      { name: ARRIVED_SUB_MODEL, schema: ArrivedSubscriptionSchema },
      { name: ARRIVED_MSG_MODEL, schema: ArrivedMessageSchema },
      { name: NOTIFY_FLOW_MODEL, schema: NotifyFlowSchema },
    ]),
  ],
  controllers: [ArrivedController],
  providers: [ArrivedService],
})
export class ArrivedModule {}
