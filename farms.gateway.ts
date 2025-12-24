/**
 * FARM DIRECTORY WEBSOCKET GATEWAY
 * Adapted from Skeleton Key's Real-Time Collaboration Patterns
 *
 * Real-Time Farm Monitoring & Collaboration
 * Supports: Live location tracking, health alerts, worker presence
 */

import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { FarmsService, GPSCoordinates, HealthStatus } from './farms.service';

// ============================================================================
// EVENT TYPES
// ============================================================================

export enum FarmEvent {
  // Connection events
  JOIN_FARM = 'farm:join',
  LEAVE_FARM = 'farm:leave',

  // Location events
  LOCATION_UPDATE = 'animal:location',
  LOCATION_BROADCAST = 'farm:location:broadcast',

  // Health events
  HEALTH_UPDATE = 'animal:health',
  HEALTH_ALERT = 'farm:health:alert',
  CRITICAL_ALERT = 'farm:critical:alert',

  // Zone events
  ZONE_CHANGE = 'animal:zone',
  ZONE_SUMMARY = 'farm:zone:summary',

  // Worker events
  WORKER_JOINED = 'worker:joined',
  WORKER_LEFT = 'worker:left',
  WORKER_PRESENCE = 'farm:workers',

  // Bulk operations
  BULK_MOVE_START = 'farm:bulk:start',
  BULK_MOVE_PROGRESS = 'farm:bulk:progress',
  BULK_MOVE_COMPLETE = 'farm:bulk:complete',
}

// ============================================================================
// DATA TRANSFER OBJECTS
// ============================================================================

export interface JoinFarmDto {
  farmId: string;
  workerId: string;
  workerName: string;
}

export interface LocationUpdateDto {
  entityId: string;
  location: GPSCoordinates;
  workerId: string;
}

export interface HealthUpdateDto {
  entityId: string;
  healthStatus: HealthStatus;
  healthNotes: string;
  workerId: string;
}

export interface BulkMoveDto {
  entityIds: string[];
  targetZone: string;
  targetLocation: GPSCoordinates;
  workerId: string;
}

// ============================================================================
// WEBSOCKET GATEWAY
// ============================================================================

@WebSocketGateway({
  cors: {
    origin: '*', // In production: specify allowed origins
    credentials: true,
  },
  namespace: '/farms',
})
export class FarmsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  // Track active connections per farm
  private farmConnections = new Map<string, Set<Socket>>();
  private workerData = new Map<
    string,
    { workerId: string; workerName: string; farmId: string }
  >();

  constructor(private farmsService: FarmsService) {}

  // ==========================================================================
  // CONNECTION LIFECYCLE
  // ==========================================================================

  handleConnection(client: Socket) {
    console.log(`🔌 Client connected: ${client.id}`);
  }

  handleDisconnect(client: Socket) {
    console.log(`🔌 Client disconnected: ${client.id}`);

    // Clean up worker data
    const workerInfo = this.workerData.get(client.id);
    if (workerInfo) {
      const { farmId, workerName } = workerInfo;

      // Remove from farm connections
      const farmSockets = this.farmConnections.get(farmId);
      if (farmSockets) {
        farmSockets.delete(client);
        if (farmSockets.size === 0) {
          this.farmConnections.delete(farmId);
        }
      }

      // Broadcast worker left
      this.server.to(`farm:${farmId}`).emit(FarmEvent.WORKER_LEFT, {
        workerName,
        timestamp: new Date(),
      });

      // Broadcast updated worker list
      this.broadcastWorkerPresence(farmId);

      this.workerData.delete(client.id);
    }
  }

  // ==========================================================================
  // ROOM MANAGEMENT
  // ==========================================================================

  @SubscribeMessage(FarmEvent.JOIN_FARM)
  async handleJoinFarm(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: JoinFarmDto,
  ) {
    const { farmId, workerId, workerName } = dto;
    const roomName = `farm:${farmId}`;

    // Join Socket.IO room
    await client.join(roomName);

    // Track connection
    if (!this.farmConnections.has(farmId)) {
      this.farmConnections.set(farmId, new Set());
    }
    this.farmConnections.get(farmId)!.add(client);

    // Store worker data
    this.workerData.set(client.id, { workerId, workerName, farmId });

    console.log(`👨‍🌾 ${workerName} joined farm ${farmId}`);

    // Broadcast to others in the farm
    client.to(roomName).emit(FarmEvent.WORKER_JOINED, {
      workerId,
      workerName,
      timestamp: new Date(),
    });

    // Send current worker list to the new joiner
    this.broadcastWorkerPresence(farmId);

    // Send current farm state
    const entities = await this.farmsService.getAllEntities(farmId);
    return {
      success: true,
      entities,
      message: `Joined farm ${farmId}`,
    };
  }

  @SubscribeMessage(FarmEvent.LEAVE_FARM)
  async handleLeaveFarm(@ConnectedSocket() client: Socket) {
    const workerInfo = this.workerData.get(client.id);
    if (!workerInfo) return;

    const { farmId } = workerInfo;
    const roomName = `farm:${farmId}`;

    await client.leave(roomName);
    this.handleDisconnect(client);

    return { success: true };
  }

  // ==========================================================================
  // LOCATION TRACKING
  // ==========================================================================

  @SubscribeMessage(FarmEvent.LOCATION_UPDATE)
  async handleLocationUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: LocationUpdateDto,
  ) {
    const workerInfo = this.workerData.get(client.id);
    if (!workerInfo) {
      return { success: false, error: 'Not connected to a farm' };
    }

    const { farmId } = workerInfo;

    try {
      // Update location with movement tracking
      const result = await this.farmsService.trackMovement(
        dto.entityId,
        dto.location,
        dto.workerId,
      );

      // Broadcast to all workers in the farm
      this.server.to(`farm:${farmId}`).emit(FarmEvent.LOCATION_BROADCAST, {
        entityId: dto.entityId,
        location: dto.location,
        updatedBy: workerInfo.workerName,
        version: result.updated.version,
        timestamp: new Date(),
      });

      // If there's an alert (large movement), broadcast it
      if (result.alert) {
        this.server.to(`farm:${farmId}`).emit(FarmEvent.HEALTH_ALERT, {
          entityId: dto.entityId,
          alert: result.alert,
          timestamp: new Date(),
        });
      }

      return { success: true, entity: result.updated };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  // ==========================================================================
  // HEALTH MONITORING
  // ==========================================================================

  @SubscribeMessage(FarmEvent.HEALTH_UPDATE)
  async handleHealthUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: HealthUpdateDto,
  ) {
    const workerInfo = this.workerData.get(client.id);
    if (!workerInfo) {
      return { success: false, error: 'Not connected to a farm' };
    }

    const { farmId } = workerInfo;

    try {
      const result = await this.farmsService.updateHealthStatus(
        dto.entityId,
        dto.healthStatus,
        dto.healthNotes,
        dto.workerId,
      );

      // Broadcast health update
      this.server.to(`farm:${farmId}`).emit(FarmEvent.HEALTH_ALERT, {
        entityId: dto.entityId,
        healthStatus: dto.healthStatus,
        healthNotes: dto.healthNotes,
        updatedBy: workerInfo.workerName,
        timestamp: new Date(),
      });

      // Critical alert: broadcast to entire farm with high priority
      if (result.critical) {
        this.server.to(`farm:${farmId}`).emit(FarmEvent.CRITICAL_ALERT, {
          entityId: dto.entityId,
          healthNotes: dto.healthNotes,
          updatedBy: workerInfo.workerName,
          timestamp: new Date(),
          priority: 'CRITICAL',
        });
      }

      return { success: true, entity: result.updated };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  // ==========================================================================
  // BULK OPERATIONS
  // ==========================================================================

  @SubscribeMessage(FarmEvent.BULK_MOVE_START)
  async handleBulkMove(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: BulkMoveDto,
  ) {
    const workerInfo = this.workerData.get(client.id);
    if (!workerInfo) {
      return { success: false, error: 'Not connected to a farm' };
    }

    const { farmId } = workerInfo;
    const totalCount = dto.entityIds.length;

    // Notify start
    this.server.to(`farm:${farmId}`).emit(FarmEvent.BULK_MOVE_START, {
      count: totalCount,
      targetZone: dto.targetZone,
      initiatedBy: workerInfo.workerName,
      timestamp: new Date(),
    });

    try {
      // Execute bulk move
      const result = await this.farmsService.bulkMove({
        entityIds: dto.entityIds,
        targetZone: dto.targetZone,
        targetLocation: dto.targetLocation,
        movedBy: dto.workerId,
      });

      // Notify progress
      this.server.to(`farm:${farmId}`).emit(FarmEvent.BULK_MOVE_PROGRESS, {
        succeeded: result.succeeded.length,
        failed: result.failed.length,
        total: totalCount,
      });

      // Notify completion
      this.server.to(`farm:${farmId}`).emit(FarmEvent.BULK_MOVE_COMPLETE, {
        succeeded: result.succeeded,
        failed: result.failed,
        targetZone: dto.targetZone,
        completedBy: workerInfo.workerName,
        timestamp: new Date(),
      });

      return { success: true, result };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  // ==========================================================================
  // ZONE OPERATIONS
  // ==========================================================================

  @SubscribeMessage(FarmEvent.ZONE_SUMMARY)
  async handleZoneSummary(@ConnectedSocket() client: Socket) {
    const workerInfo = this.workerData.get(client.id);
    if (!workerInfo) {
      return { success: false, error: 'Not connected to a farm' };
    }

    const { farmId } = workerInfo;

    try {
      const summary = await this.farmsService.getZoneSummary(farmId);
      return { success: true, summary };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  // ==========================================================================
  // WORKER PRESENCE
  // ==========================================================================

  private broadcastWorkerPresence(farmId: string) {
    const workers = [];
    const farmSockets = this.farmConnections.get(farmId);

    if (farmSockets) {
      for (const socket of farmSockets) {
        const workerInfo = this.workerData.get(socket.id);
        if (workerInfo) {
          workers.push({
            workerId: workerInfo.workerId,
            workerName: workerInfo.workerName,
          });
        }
      }
    }

    this.server.to(`farm:${farmId}`).emit(FarmEvent.WORKER_PRESENCE, {
      workers,
      count: workers.length,
      timestamp: new Date(),
    });
  }

  // ==========================================================================
  // ADMIN UTILITIES
  // ==========================================================================

  /**
   * Get active connection count for a farm
   */
  getFarmConnectionCount(farmId: string): number {
    const farmSockets = this.farmConnections.get(farmId);
    return farmSockets ? farmSockets.size : 0;
  }

  /**
   * Broadcast message to entire farm
   */
  broadcastToFarm(farmId: string, event: string, data: any) {
    this.server.to(`farm:${farmId}`).emit(event, data);
  }

  /**
   * Emergency broadcast to all farms
   */
  emergencyBroadcast(message: string, data?: any) {
    this.server.emit('emergency', {
      message,
      data,
      timestamp: new Date(),
    });
  }
}

// ============================================================================
// CLIENT USAGE EXAMPLES
// ============================================================================

/**
 * EXAMPLE 1: Connect to farm and track presence
 *
 * const socket = io('http://localhost:3000/farms');
 *
 * socket.emit('farm:join', {
 *   farmId: 'farm-1',
 *   workerId: 'worker-123',
 *   workerName: 'John Doe'
 * }, (response) => {
 *   console.log('Joined farm:', response.entities);
 * });
 *
 * socket.on('worker:joined', (data) => {
 *   console.log(`${data.workerName} joined the farm`);
 * });
 *
 * socket.on('farm:workers', (data) => {
 *   console.log(`${data.count} workers online:`, data.workers);
 * });
 */

/**
 * EXAMPLE 2: Real-time location tracking
 *
 * socket.emit('animal:location', {
 *   entityId: 'cow-123',
 *   location: {
 *     latitude: 40.7128,
 *     longitude: -74.0060,
 *     timestamp: new Date()
 *   },
 *   workerId: 'worker-123'
 * });
 *
 * socket.on('farm:location:broadcast', (data) => {
 *   console.log(`${data.entityId} moved by ${data.updatedBy}`);
 *   updateMapMarker(data.entityId, data.location);
 * });
 */

/**
 * EXAMPLE 3: Health alerts
 *
 * socket.emit('animal:health', {
 *   entityId: 'cow-123',
 *   healthStatus: 'SICK',
 *   healthNotes: 'Limping on right leg',
 *   workerId: 'worker-123'
 * });
 *
 * socket.on('farm:critical:alert', (data) => {
 *   // Show urgent notification
 *   showCriticalAlert(`${data.entityId} needs immediate attention!`);
 * });
 */

/**
 * EXAMPLE 4: Bulk move with progress
 *
 * socket.emit('farm:bulk:start', {
 *   entityIds: ['cow-1', 'cow-2', 'cow-3'],
 *   targetZone: 'pasture-5',
 *   targetLocation: { latitude: 40.7128, longitude: -74.0060, timestamp: new Date() },
 *   workerId: 'worker-123'
 * });
 *
 * socket.on('farm:bulk:progress', (data) => {
 *   updateProgressBar(data.succeeded, data.total);
 * });
 *
 * socket.on('farm:bulk:complete', (data) => {
 *   console.log(`Moved ${data.succeeded.length} animals to ${data.targetZone}`);
 * });
 */
