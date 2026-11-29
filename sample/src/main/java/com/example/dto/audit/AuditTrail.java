package com.example.dto.audit;

/**
 * 审计信息(展平进宿主模型)
 */
public class AuditTrail {

    /** 操作人 */
    private String operator;

    /** 操作时间 */
    private java.time.LocalDateTime operatedAt;

    /** 隐藏字段,不应被展平 */
    @com.fasterxml.jackson.annotation.JsonIgnore
    private String secretNote;
}
