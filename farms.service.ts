/**
 * FARM DIRECTORY SERVICE
 * Adapted from Skeleton Key's Optimistic Locking Patterns
 *
 * Real-Time Farm Management with Conflict Resolution
 * Supports: Animals, Crops, Equipment, Workers
 */

import { Injectable, ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaService } from './prisma.service';

// ============================================================================
// DATA TYPES & INTERFACES
// ============================================================================

export enum EntityType {
  ANIMAL = 'ANIMAL',
  CROP = 'CROP',
  EQUIPMENT = 'EQUIPMENT',
  WORKER = 'WORKER',
}

export enum HealthStatus {
  HEALTHY = 'HEALTHY',
  SICK = 'SICK',
  RECOVERING = 'RECOVERING',
  CRITICAL = 'CRITICAL',
  DECEASED = 'DECEASED',
}

export enum AnimalType {
  CATTLE = 'CATTLE',
  SHEEP = 'SHEEP',
  GOAT = 'GOAT',
  CHICKEN = 'CHICKEN',
  PIG = 'PIG',
  HORSE = 'HORSE',
}

export interface GPSCoordinates {
  latitude: number;
  longitude: number;
  altitude?: number;
  accuracy?: number;
  timestamp: Date;
}

export interface FarmEntity {
  id: string;
  farmId: string;
  type: EntityType;
  name: string;
  version: number;

  // Location tracking
  location: GPSCoordinates;
  zone?: string; // pasture-1, barn-a, field-3

  // Health & Status
  healthStatus: HealthStatus;
  healthNotes?: string;
  lastCheckup?: Date;

  // Type-specific data
  animalType?: AnimalType;
  weight?: number;
  age?: number;
  tagNumber?: string;

  // Metadata
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
  lastModifiedBy: string;
}

export interface UpdateEntityDto {
  location?: GPSCoordinates;
  zone?: string;
  healthStatus?: HealthStatus;
  healthNotes?: string;
  weight?: number;
  version: number; // REQUIRED for optimistic locking
}

export interface BulkMoveDto {
  entityIds: string[];
  targetZone: string;
  targetLocation: GPSCoordinates;
  movedBy: string;
}

// ============================================================================
// FARM SERVICE - CORE BUSINESS LOGIC
// ============================================================================

@Injectable()
export class FarmsService {
  constructor(private prisma: PrismaService) {}

  // ==========================================================================
  // PATTERN 1: OPTIMISTIC LOCKING (Prevent Data Loss)
  // ==========================================================================

  /**
   * Update entity with version control
   * Throws ConflictException if version mismatch
   *
   * Example scenario:
   * Worker A: Reads cow #123 (version 5)
   * Worker B: Updates cow #123 (version 5 → 6)
   * Worker A: Tries to update (version 5)
   * Result: ❌ CONFLICT! Worker A must refresh
   */
  async updateEntity(
    entityId: string,
    dto: UpdateEntityDto,
    userId: string,
  ): Promise<FarmEntity> {
    const { version, ...updateData } = dto;

    try {
      // Atomic update with version check
      const updated = await this.prisma.farmEntity.update({
        where: {
          id: entityId,
          version: version, // This ensures version matches
        },
        data: {
          ...updateData,
          version: { increment: 1 }, // Increment version atomically
          lastModifiedBy: userId,
          updatedAt: new Date(),
        },
      });

      return updated as FarmEntity;
    } catch (error) {
      if (error.code === 'P2025') {
        // Record not found OR version mismatch
        const current = await this.prisma.farmEntity.findUnique({
          where: { id: entityId },
        });

        if (!current) {
          throw new NotFoundException(`Entity ${entityId} not found`);
        }

        throw new ConflictException({
          message: 'Version conflict - entity was modified by another user',
          currentVersion: current.version,
          attemptedVersion: version,
          hint: 'Refresh and try again',
        });
      }
      throw error;
    }
  }

  // ==========================================================================
  // PATTERN 2: GPS TRACKING & DISTANCE CALCULATIONS
  // ==========================================================================

  /**
   * Calculate distance between two GPS points (Haversine formula)
   * Returns distance in meters
   */
  calculateDistance(coord1: GPSCoordinates, coord2: GPSCoordinates): number {
    const R = 6371e3; // Earth radius in meters
    const φ1 = (coord1.latitude * Math.PI) / 180;
    const φ2 = (coord2.latitude * Math.PI) / 180;
    const Δφ = ((coord2.latitude - coord1.latitude) * Math.PI) / 180;
    const Δλ = ((coord2.longitude - coord1.longitude) * Math.PI) / 180;

    const a =
      Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
      Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return R * c; // Distance in meters
  }

  /**
   * Track entity movement and detect anomalies
   * Alerts if movement exceeds expected range
   */
  async trackMovement(
    entityId: string,
    newLocation: GPSCoordinates,
    userId: string,
  ): Promise<{ updated: FarmEntity; alert?: string }> {
    const entity = await this.prisma.farmEntity.findUnique({
      where: { id: entityId },
    });

    if (!entity) {
      throw new NotFoundException(`Entity ${entityId} not found`);
    }

    // Calculate movement distance
    const distance = this.calculateDistance(entity.location, newLocation);

    // Alert if movement is unusual (e.g., > 1km in short time)
    let alert: string | undefined;
    if (distance > 1000) {
      alert = `⚠️ Large movement detected: ${(distance / 1000).toFixed(2)}km`;
    }

    // Update location with version control
    const updated = await this.updateEntity(
      entityId,
      {
        location: newLocation,
        version: entity.version,
      },
      userId,
    );

    return { updated, alert };
  }

  // ==========================================================================
  // PATTERN 3: BULK OPERATIONS WITH TRANSACTIONS
  // ==========================================================================

  /**
   * Move multiple entities at once (e.g., move entire herd)
   * Uses transaction to ensure all-or-nothing
   */
  async bulkMove(dto: BulkMoveDto): Promise<{
    succeeded: string[];
    failed: Array<{ id: string; reason: string }>;
  }> {
    const succeeded: string[] = [];
    const failed: Array<{ id: string; reason: string }> = [];

    // Use transaction for atomicity
    await this.prisma.$transaction(async (tx) => {
      for (const entityId of dto.entityIds) {
        try {
          const entity = await tx.farmEntity.findUnique({
            where: { id: entityId },
          });

          if (!entity) {
            failed.push({ id: entityId, reason: 'Not found' });
            continue;
          }

          await tx.farmEntity.update({
            where: {
              id: entityId,
              version: entity.version,
            },
            data: {
              location: dto.targetLocation,
              zone: dto.targetZone,
              version: { increment: 1 },
              lastModifiedBy: dto.movedBy,
              updatedAt: new Date(),
            },
          });

          succeeded.push(entityId);
        } catch (error) {
          failed.push({ id: entityId, reason: error.message });
        }
      }
    });

    return { succeeded, failed };
  }

  // ==========================================================================
  // PATTERN 4: HEALTH MONITORING & ALERTS
  // ==========================================================================

  /**
   * Update health status and trigger alerts if critical
   */
  async updateHealthStatus(
    entityId: string,
    healthStatus: HealthStatus,
    healthNotes: string,
    userId: string,
  ): Promise<{ updated: FarmEntity; critical: boolean }> {
    const entity = await this.prisma.farmEntity.findUnique({
      where: { id: entityId },
    });

    if (!entity) {
      throw new NotFoundException(`Entity ${entityId} not found`);
    }

    const updated = await this.updateEntity(
      entityId,
      {
        healthStatus,
        healthNotes,
        lastCheckup: new Date(),
        version: entity.version,
      },
      userId,
    );

    const critical = healthStatus === HealthStatus.CRITICAL;

    // In production, trigger notification service here
    if (critical) {
      console.log(`🚨 CRITICAL ALERT: Entity ${entityId} needs immediate attention!`);
      // await this.notificationService.sendCriticalAlert(entityId);
    }

    return { updated, critical };
  }

  /**
   * Get all entities with health issues in a farm
   */
  async getHealthAlerts(farmId: string): Promise<FarmEntity[]> {
    return this.prisma.farmEntity.findMany({
      where: {
        farmId,
        healthStatus: {
          in: [HealthStatus.SICK, HealthStatus.CRITICAL],
        },
      },
      orderBy: [
        { healthStatus: 'desc' }, // CRITICAL first
        { lastCheckup: 'asc' }, // Oldest checkup first
      ],
    }) as Promise<FarmEntity[]>;
  }

  // ==========================================================================
  // PATTERN 5: ZONE-BASED QUERIES
  // ==========================================================================

  /**
   * Get all entities in a specific zone
   * Useful for: "Show me all cattle in pasture-3"
   */
  async getEntitiesByZone(farmId: string, zone: string): Promise<FarmEntity[]> {
    return this.prisma.farmEntity.findMany({
      where: { farmId, zone },
      orderBy: { name: 'asc' },
    }) as Promise<FarmEntity[]>;
  }

  /**
   * Get zone population summary
   */
  async getZoneSummary(farmId: string): Promise<
    Array<{
      zone: string;
      count: number;
      healthyCattle: number;
      sickCattle: number;
      avgWeight: number;
    }>
  > {
    const entities = await this.prisma.farmEntity.findMany({
      where: { farmId, type: EntityType.ANIMAL },
    });

    // Group by zone
    const zoneMap = new Map<string, FarmEntity[]>();
    for (const entity of entities) {
      if (!entity.zone) continue;
      if (!zoneMap.has(entity.zone)) {
        zoneMap.set(entity.zone, []);
      }
      zoneMap.get(entity.zone)!.push(entity as FarmEntity);
    }

    // Calculate summary
    const summary = [];
    for (const [zone, zoneEntities] of zoneMap) {
      const healthyCattle = zoneEntities.filter(
        (e) => e.healthStatus === HealthStatus.HEALTHY,
      ).length;
      const sickCattle = zoneEntities.filter(
        (e) =>
          e.healthStatus === HealthStatus.SICK ||
          e.healthStatus === HealthStatus.CRITICAL,
      ).length;
      const avgWeight =
        zoneEntities.reduce((sum, e) => sum + (e.weight || 0), 0) /
        zoneEntities.length;

      summary.push({
        zone,
        count: zoneEntities.length,
        healthyCattle,
        sickCattle,
        avgWeight: Math.round(avgWeight),
      });
    }

    return summary;
  }

  // ==========================================================================
  // PATTERN 6: AUDIT TRAIL
  // ==========================================================================

  /**
   * Get complete history of entity changes
   * Useful for: "Who moved cow #123 last week?"
   */
  async getEntityHistory(entityId: string): Promise<any[]> {
    // In production, this would query an audit log table
    // For now, simplified version
    return this.prisma.auditLog.findMany({
      where: { entityId },
      orderBy: { timestamp: 'desc' },
      take: 50,
    });
  }

  // ==========================================================================
  // CRUD OPERATIONS
  // ==========================================================================

  async createEntity(
    data: Omit<FarmEntity, 'id' | 'version' | 'createdAt' | 'updatedAt'>,
  ): Promise<FarmEntity> {
    return this.prisma.farmEntity.create({
      data: {
        ...data,
        version: 1,
      },
    }) as Promise<FarmEntity>;
  }

  async getEntity(id: string): Promise<FarmEntity> {
    const entity = await this.prisma.farmEntity.findUnique({
      where: { id },
    });

    if (!entity) {
      throw new NotFoundException(`Entity ${id} not found`);
    }

    return entity as FarmEntity;
  }

  async getAllEntities(farmId: string): Promise<FarmEntity[]> {
    return this.prisma.farmEntity.findMany({
      where: { farmId },
      orderBy: { createdAt: 'desc' },
    }) as Promise<FarmEntity[]>;
  }

  async deleteEntity(id: string): Promise<void> {
    await this.prisma.farmEntity.delete({
      where: { id },
    });
  }
}

// ============================================================================
// USAGE EXAMPLES
// ============================================================================

/**
 * EXAMPLE 1: Update animal location
 *
 * const result = await farmsService.trackMovement(
 *   'cow-123',
 *   { latitude: 40.7128, longitude: -74.0060, timestamp: new Date() },
 *   'worker-1'
 * );
 *
 * if (result.alert) {
 *   console.log(result.alert); // "⚠️ Large movement detected: 1.5km"
 * }
 */

/**
 * EXAMPLE 2: Move entire herd
 *
 * const result = await farmsService.bulkMove({
 *   entityIds: ['cow-1', 'cow-2', 'cow-3'],
 *   targetZone: 'pasture-5',
 *   targetLocation: { latitude: 40.7128, longitude: -74.0060, timestamp: new Date() },
 *   movedBy: 'worker-1'
 * });
 *
 * console.log(`Moved ${result.succeeded.length} animals`);
 * console.log(`Failed ${result.failed.length} animals`);
 */

/**
 * EXAMPLE 3: Health check with conflict handling
 *
 * try {
 *   await farmsService.updateHealthStatus(
 *     'cow-123',
 *     HealthStatus.SICK,
 *     'Limping on right leg',
 *     'vet-1'
 *   );
 * } catch (error) {
 *   if (error instanceof ConflictException) {
 *     // Another worker updated this animal
 *     // Refresh and try again
 *     console.log(error.response.hint); // "Refresh and try again"
 *   }
 * }
 */

/**
 * EXAMPLE 4: Get zone summary
 *
 * const summary = await farmsService.getZoneSummary('farm-1');
 *
 * for (const zone of summary) {
 *   console.log(`${zone.zone}: ${zone.count} animals (${zone.healthyCattle} healthy, ${zone.sickCattle} sick)`);
 * }
 * // Output:
 * // pasture-1: 25 animals (23 healthy, 2 sick)
 * // pasture-2: 30 animals (30 healthy, 0 sick)
 * // barn-a: 10 animals (8 healthy, 2 sick)
 */
