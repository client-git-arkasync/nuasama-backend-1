import prisma from '../../../lib/prisma';
import { AppError } from '../../../utils/AppError';
import { z } from 'zod';
import { RavaPayClient } from '../../../lib/ravapay';
import { rollbackOrderItemsAndVoucher } from '../utils/orderRollback';

export const createOrderSchema = z.object({
  order_type: z.enum(['dine_in', 'take_away']),
  dine_in_date: z.string().optional(),
  dine_in_time: z.string().optional(),
  user_voucher_id: z.string().uuid().optional(),
  items: z.array(z.object({
    menu_item_id: z.string().uuid(),
    qty: z.number().int().min(1),
    notes: z.string().max(255).optional().nullable(),
  })).optional(),
});

export const uploadProofSchema = z.object({});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;

/** Generate display ID: #username + order-count-today + ddmmyy
 *  Example: deco1270926 (for user 'Deco Prasetya', 1st order, 27 Sep 2026)
 */
async function generateDisplayId(userId: string): Promise<string> {
  const user = await prisma.users.findUnique({ where: { id: userId }, select: { name: true } });
  const namePart = (user?.name || 'u')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 8);

  const now = new Date();
  // Count orders this user has placed today
  const startOfDay = new Date(now); startOfDay.setHours(0, 0, 0, 0);
  const endOfDay = new Date(now); endOfDay.setHours(23, 59, 59, 999);
  const countToday = await prisma.orders.count({
    where: { user_id: userId, created_at: { gte: startOfDay, lte: endOfDay } },
  });

  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const yy = String(now.getFullYear()).slice(-2);

  return `${namePart}${countToday + 1}${dd}${mm}${yy}`;
}

export class OrderService {
  private static STATIC_QRIS_URL = process.env.STATIC_QRIS_URL || '';

  async createOrder(userId: string, params: CreateOrderInput) {
    // Check phone number
    const user = await prisma.users.findUnique({ where: { id: userId } });
    if (!user) throw new AppError('Pengguna tidak ditemukan', 404);
    if (!user.phone_number) throw new AppError('Nomor telepon wajib dilengkapi sebelum checkout', 422);

    // Validate dine-in
    if (params.order_type === 'dine_in') {
      if (!params.dine_in_date || !params.dine_in_time) {
        throw new AppError('Tanggal dan jam kedatangan wajib diisi untuk Dine In', 400);
      }
      const dineDate = new Date(params.dine_in_date);
      const today = new Date(); today.setHours(0,0,0,0);
      if (dineDate < today) throw new AppError('Tanggal kedatangan tidak valid atau sudah berlalu', 400);
    }

    // Get cart items or payload items
    let cartItems: Array<{ menu_item_id: string; qty: number; price: number; name: string; use_stock?: boolean; notes?: string | null }> = [];

    if (params.items && params.items.length > 0) {
      for (const reqItem of params.items) {
        const mi = await prisma.menuItem.findFirst({
          where: { id: reqItem.menu_item_id },
        });
        if (mi) {
          const isOutOfStock = mi.stock_status === 'nonaktif' || (mi.use_stock && (mi.stock_quantity ?? 0) < reqItem.qty);
          if (isOutOfStock) throw new AppError(`Menu ${mi.name} stok tidak mencukupi atau sedang habis`, 400);

          cartItems.push({ 
            menu_item_id: mi.id, 
            qty: reqItem.qty, 
            price: mi.discount_price ? Number(mi.discount_price) : Number(mi.price), 
            name: mi.name,
            use_stock: mi.use_stock,
            notes: reqItem.notes ? reqItem.notes.trim().slice(0, 255) : null,
          });
        }
      }
    } else {
      const dbCart = await prisma.cart_items.findMany({
        where: { user_id: userId },
      });
      const menuIds = dbCart.map(ci => ci.menu_item_id);
      const activeMenus = await prisma.menuItem.findMany({
        where: { id: { in: menuIds } },
      });
      const activeMenuMap = new Map(activeMenus.map(m => [m.id, m]));
      for (const ci of dbCart) {
        const mi = activeMenuMap.get(ci.menu_item_id);
        if (mi) {
          const isOutOfStock = mi.stock_status === 'nonaktif' || (mi.use_stock && (mi.stock_quantity ?? 0) < ci.qty);
          if (isOutOfStock) throw new AppError(`Menu ${mi.name} stok tidak mencukupi atau sedang habis`, 400);

          cartItems.push({
            menu_item_id: ci.menu_item_id,
            qty: ci.qty,
            price: mi.discount_price ? Number(mi.discount_price) : Number(mi.price),
            name: mi.name,
            use_stock: mi.use_stock,
            notes: ci.notes || null,
          });
        }
      }
    }

    if (cartItems.length === 0) throw new AppError('Keranjang belanja kosong', 400);

    const subtotal = cartItems.reduce((sum, ci) => sum + ci.price * ci.qty, 0);

    const ppnSetting = await prisma.app_settings.findUnique({ where: { key: 'ppn' } });
    const usePpnSetting = await prisma.app_settings.findUnique({ where: { key: 'use_ppn' } });
    const usePpn = usePpnSetting?.value === 'true';
    const ppnRate = usePpn && ppnSetting ? Number(ppnSetting.value) / 100 : 0;
    const tax = Math.round(subtotal * ppnRate);

    // Voucher validation
    let discountAmount = 0;
    let appliedUserVoucherId: string | null = null;
    if (params.user_voucher_id) {
      const uv = await prisma.user_vouchers.findFirst({
        where: { id: params.user_voucher_id, user_id: userId, is_used: false },
        include: { vouchers: true },
      });
      if (!uv) throw new AppError('Voucher tidak valid atau sudah digunakan', 400);
      const v = uv.vouchers;
      if (!v.is_active) throw new AppError('Voucher sudah tidak aktif', 400);
      if (subtotal < Number(v.min_purchase)) {
        throw new AppError(`Minimum pembelian untuk voucher ini adalah ${Number(v.min_purchase).toLocaleString('id-ID')}`, 400);
      }
      discountAmount = Math.min(Number(v.discount_amount), subtotal);
      appliedUserVoucherId = uv.id;
    }

    const total = subtotal + tax - discountAmount;

    // Transaction: create order + order_items + clear cart
    const displayId = await generateDisplayId(userId);
    const order = await prisma.$transaction(async (tx) => {
      const newOrder = await tx.orders.create({
        data: {
          user_id: userId,
          display_id: displayId,
          order_type: params.order_type,
          dine_in_date: params.dine_in_date ? new Date(params.dine_in_date) : null,
          dine_in_time: params.dine_in_time || null,
          total_price: total,
          status: 'menunggu_pembayaran',
          user_voucher_id: appliedUserVoucherId,
        },
      });

      await tx.order_items.createMany({
        data: cartItems.map(ci => ({
          order_id: newOrder.id,
          menu_item_id: ci.menu_item_id,
          qty: ci.qty,
          price_at_order: ci.price,
          notes: ci.notes || null,
        })),
      });

      // Clear cart
      await tx.cart_items.deleteMany({ where: { user_id: userId } });

      // Deduct stock for items that use stock
      for (const ci of cartItems) {
        if ((ci as any).use_stock) {
          await tx.menuItem.update({
            where: { id: ci.menu_item_id },
            data: { stock_quantity: { decrement: ci.qty } }
          });
        }
      }

      // Mark voucher as used
      if (appliedUserVoucherId) {
        await tx.user_vouchers.update({
          where: { id: appliedUserVoucherId },
          data: { is_used: true, used_at: new Date() },
        });
      }

      return newOrder;
    });

    // Sync: generate QRIS via RavaPay and save transaction ID
    if (process.env.RAVAPAY_API_KEY) {
      try {
        const qris = await RavaPayClient.createQRIS(total, `Order #${order.id.slice(0, 8)}`);
        await prisma.orders.update({
          where: { id: order.id },
          data: {
            ravapay_transaction_id: qris.transaction_id,
            ravapay_qr_url: qris.qr_url,
          },
        });
        console.log(`[RavaPay] QRIS dibuat untuk order ${order.id}: ${qris.transaction_id}`);
      } catch (err: any) {
        console.error(`[RavaPay] Gagal membuat QRIS untuk order ${order.id}:`, err.message);
      }
    }

    return this.buildOrderResponse(order.id);
  }

  async getPaymentInfo(userId: string, orderId: string) {
    let order = await prisma.orders.findFirst({
      where: { id: orderId, user_id: userId },
    });
    if (!order) throw new AppError('Pesanan tidak ditemukan', 404);

    // If qris_url is empty (old order or failed generation), try to generate now
    if (!order.ravapay_qr_url && process.env.RAVAPAY_API_KEY) {
      try {
        const qris = await RavaPayClient.createQRIS(
          Number(order.total_price),
          `Order #${order.id.slice(0, 8)}`
        );
        order = await prisma.orders.update({
          where: { id: order.id },
          data: {
            ravapay_transaction_id: qris.transaction_id,
            ravapay_qr_url: qris.qr_url,
          },
        });
        console.log(`[RavaPay] QRIS di-generate ulang untuk order ${order.id}: ${qris.transaction_id}`);
      } catch (err: any) {
        console.error(`[RavaPay] Gagal generate ulang QRIS untuk order ${order.id}:`, err.message);
      }
    }

    return {
      order_id: order.id,
      total_price: Number(order.total_price),
      qris_url: order.ravapay_qr_url || '',
      transaction_id: order.ravapay_transaction_id || '',
      status: order.status,
    };
  }

  async getOrderStatus(userId: string, orderId: string) {
    const order = await prisma.orders.findFirst({
      where: { id: orderId, user_id: userId },
      select: { id: true, status: true },
    });
    if (!order) throw new AppError('Pesanan tidak ditemukan', 404);
    return { id: order.id, status: order.status };
  }

  async getOrderById(userId: string, orderId: string) {
    let order = await prisma.orders.findFirst({ where: { id: orderId, user_id: userId } });
    if (!order) throw new AppError('Pesanan tidak ditemukan', 404);

    // Auto-sync with RavaPay for sandbox/local dev (since webhook might not reach localhost)
    if (order.status === 'menunggu_pembayaran' && order.ravapay_transaction_id) {
      try {
        const statusData = await RavaPayClient.getTransactionStatus(order.ravapay_transaction_id);
        if (statusData.status === 'success') {
          const points = Math.floor(Number(order.total_price) / 10000);
          order = await prisma.$transaction(async (tx) => {
            const updatedOrder = await tx.orders.update({
              where: { id: order!.id },
              data: { status: 'diproses' },
            });
            if (points > 0) {
              await tx.users.update({
                where: { id: order!.user_id },
                data: { nuasama_point: { increment: points } },
              });
            }
            return updatedOrder;
          });
        } else if (statusData.status === 'expired' || statusData.status === 'cancel') {
          order = await prisma.$transaction(async (tx) => {
            const updated = await tx.orders.update({
              where: { id: order!.id },
              data: { status: 'ditolak' },
            });
            await rollbackOrderItemsAndVoucher(tx, order!.id);
            return updated;
          });
        }
      } catch (err: any) {
        console.error('[Sync] RavaPay sync failed:', err.message);
      }
    }

    return this.buildOrderResponse(order.id);
  }

  async getCustomerOrders(userId: string) {
    const orders = await prisma.orders.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
    });

    const result = await Promise.all(orders.map(o => this.buildOrderResponse(o.id)));
    return { orders: result, total: result.length };
  }

  async uploadPaymentProof(userId: string, orderId: string, proofUrl: string) {
    const order = await prisma.orders.findFirst({ where: { id: orderId, user_id: userId } });
    if (!order) throw new AppError('Pesanan tidak ditemukan', 404);

    const doneStatuses = ['diproses', 'siap', 'selesai'];
    if (doneStatuses.includes(order.status)) {
      throw new AppError('Pesanan ini sudah diverifikasi dan tidak dapat mengubah bukti pembayaran', 400);
    }

    await prisma.orders.update({
      where: { id: orderId },
      data: { payment_proof_url: proofUrl, status: 'menunggu_verifikasi' },
    });
  }

  private async buildOrderResponse(orderId: string) {
    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      include: {
        order_items: {
          include: { menu_items: { select: { name: true, photo_url: true, product_type: true } } },
        },
      },
    });
    if (!order) throw new AppError('Pesanan tidak ditemukan', 404);

    return {
      id: order.id,
      display_id: order.display_id || order.id.slice(0, 8).toUpperCase(),
      order_type: order.order_type,
      status: order.status,
      total_price: Number(order.total_price),
      dine_in_date: order.dine_in_date ? order.dine_in_date.toISOString().split('T')[0] : null,
      dine_in_time: order.dine_in_time,
      payment_proof_url: order.payment_proof_url || '',
      created_at: order.created_at,
      items: order.order_items.map(oi => ({
        menu_item_id: oi.menu_item_id,
        menu_name: oi.menu_items.name,
        product_type: (oi.menu_items as any).product_type || 'fnb',
        photo_url: oi.menu_items.photo_url || '',
        qty: oi.qty,
        price_at_order: Number(oi.price_at_order),
        subtotal: Number(oi.price_at_order) * oi.qty,
        notes: oi.notes || '',
      })),
    };
  }
}

export const orderService = new OrderService();
